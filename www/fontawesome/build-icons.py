#!/usr/bin/env python3
"""Automate - builds the site's icons from the full Font Awesome kit in this folder.

Scans the site (www/html) for the icons and styles it names and writes only those into an
output folder outside the site, laid out as the site is, so they can be copied over it:
  styles/icons.min.css   their rules
  fonts/fa-<style>.woff2 one font per style the site uses, holding its glyphs: fa-solid (fas),
                         fa-regular (far), fa-light (fal), fa-duotone (fad), fa-brands (fab)
A style is in use when a class names it with an icon ("fas fa-bell", 'fas'), or a sheet
selects it (.fas); a style's font holds every icon the site names that the style draws.

  build-icons.py --out DIR            reads www/html, writes DIR/styles and DIR/fonts
  build-icons.py --out DIR --site S   reads another copy of the site
  build-icons.py --out DIR --check    only reports whether the site names an icon not built into
                                      DIR yet

The built files are never kept in the repo. login.sh builds them on mgmt into its cache,
/tmp/proos-fontcache, and copies them into every deploy of the site; an agent testing the site
builds them into its own /tmp folder and serves them over the site's (www/CLAUDE.md, Testing).

Exit status: 0 built, or nothing new to build; 1 (--check) an icon, or a style's font, is not built yet;
2 the check or the build failed.

It needs fontTools and brotli: on mgmt its installer adds python3-fonttools and python3-brotli;
elsewhere: python3 -m venv /tmp/fa && /tmp/fa/bin/pip install fonttools brotli
then: /tmp/fa/bin/python www/fontawesome/build-icons.py --out /tmp/fa-icons
"""

import argparse
import glob
import logging
import os
import re
import sys
import tempfile

KIT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_SITE_DIR = os.path.join(os.path.dirname(KIT_DIR), 'html')
KIT_CSS = os.path.join(KIT_DIR, 'css', 'all.min.css')
OUT_CSS_NAME = os.path.join('styles', 'icons.min.css')
OUT_FONT_DIR_NAME = 'fonts'
# the site's folders of modules, read for icon names along with main.js in its root
MODULE_DIR_NAMES = ('core', 'apps', 'rooms')

# the kit's font styles: class name -> family, weight and the font built for it
ICON_STYLES = {
    'fad': {'family': 'Font Awesome 5 Duotone', 'weight': '900', 'font': 'fa-duotone.woff2'},
    'fab': {'family': 'Font Awesome 5 Brands', 'weight': '400', 'font': 'fa-brands.woff2'},
    'fas': {'family': 'Font Awesome 5 Pro', 'weight': '900', 'font': 'fa-solid.woff2'},
    'far': {'family': 'Font Awesome 5 Pro', 'weight': '400', 'font': 'fa-regular.woff2'},
    'fal': {'family': 'Font Awesome 5 Pro', 'weight': '300', 'font': 'fa-light.woff2'},
}
# The icons' code points, as the kit's split fonts have it. Leaving the space character out
# keeps these fonts from being an icon's first font, whose height sets its baseline.
ICON_UNICODE_RANGE = 'U+e000-f8ff,U+10e000-10f8ff'
# an fa-* name, but not the end of a longer word or a --fa-* custom property
ICON_TOKEN = re.compile(r'(?<![\w-])fa-[a-z0-9-]+')
# A style class: before an icon or a closing quote ("fas fa-bell", 'fas'), or a selector
# (.fas). The word alone is not one, as "far" is also English.
STYLE_TOKEN = re.compile(r'(?<![\w-])(fa[srldb])(?=\s+fa-[a-z0-9]|\s*[\'"`])|\.(fa[srldb])(?![\w-])')
CLASS_NAME = re.compile(r'\.([A-Za-z0-9_-]+)')
RULE = re.compile(r'([^{}]+)\{([^{}]*)\}')
CONTENT_CODE = re.compile(r'content:"\\([0-9a-fA-F]+)"')

EXIT_NOTHING_NEW = 0
EXIT_NOT_BUILT = 1
EXIT_FAILED = 2


def used_classes(site_dir):
    """Every fa-* class the site's sources name, with the style classes it uses."""
    sources = glob.glob(os.path.join(site_dir, '*.js'))
    for module_dir_name in MODULE_DIR_NAMES:
        sources += glob.glob(os.path.join(site_dir, module_dir_name, '*.js'))
    sources += glob.glob(os.path.join(site_dir, 'styles', '*.css'))
    sources.append(os.path.join(site_dir, 'index.html'))
    names = set()
    for path in sources:
        file_name = os.path.basename(path)
        if file_name == 'icons.min.css' or file_name.startswith('._'):
            continue
        with open(path, errors='ignore') as handle:
            text = handle.read()
        names.update(ICON_TOKEN.findall(text))
        for class_style, selector_style in STYLE_TOKEN.findall(text):
            names.add(class_style or selector_style)
    # a built font's own name (index.html preloads fonts/fa-duotone.woff2) is not an icon
    font_names = {style['font'].removesuffix('.woff2') for style in ICON_STYLES.values()}
    return names - font_names


def used_styles(classes):
    """The style classes among some class names, in ICON_STYLES order: ['fad', 'fab']."""
    return [style_class for style_class in ICON_STYLES if style_class in classes]


def style_font_path(out_dir, style_class):
    """Where a style's built font goes in the output folder."""
    return os.path.join(out_dir, OUT_FONT_DIR_NAME, ICON_STYLES[style_class]['font'])


def plain_rules(css):
    """Sheet text -> its ordinary rules as (selector, body), without comments, keyframes and
    font-faces."""
    plain = re.sub(r'@(-webkit-)?keyframes[^{]*\{.*?\}\}', '', css, flags=re.S)
    plain = re.sub(r'/\*.*?\*/', '', plain, flags=re.S)
    plain = re.sub(r'@font-face\{[^}]*\}', '', plain)
    return RULE.findall(plain)


def split_kit(css):
    """Kit text -> (font-face bodies, spin keyframes, ordinary rules as (selector, body))."""
    keyframes = re.search(r'@keyframes fa-spin\{.*?\}\}', css, re.S).group(0)
    uncommented = re.sub(r'/\*.*?\*/', '', css, flags=re.S)
    font_faces = re.findall(r'@font-face\{([^}]*)\}', uncommented)
    return font_faces, keyframes, plain_rules(css)


def selector_classes(rules):
    """Every class name the rules' selectors hold: [('.fa-sun:before', ...)] -> {'fa-sun'}."""
    names = set()
    for selector_list, _ in rules:
        names.update(CLASS_NAME.findall(selector_list))
    return names


def kept_rules(rules, classes):
    """The rules whose selectors name only classes in use, each trimmed to those selectors."""
    kept = []
    for selector_list, body in rules:
        selectors = []
        for selector in selector_list.split(','):
            names = CLASS_NAME.findall(selector)
            if names and all(name in classes for name in names):
                selectors.append(selector.strip())
        if selectors:
            kept.append((','.join(selectors), body))
    return kept


def font_faces_by_family(font_faces):
    """{ (family, weight): [(woff2 file name, [(first code, last code)])] }, from the kit's
    font-faces: the three Pro styles share a family and differ by weight."""
    families = {}
    for body in font_faces:
        family = (re.search(r'font-family:"([^"]+)"', body).group(1),
                  re.search(r'font-weight:(\d+)', body).group(1))
        font_file = re.search(r'url\(\.\./webfonts/([^)]+\.woff2)\)', body).group(1)
        spans = []
        for part in re.search(r'unicode-range:([^;}]+)', body).group(1).split(','):
            first, _, last = part.strip().replace('U+', '').partition('-')
            spans.append((int(first, 16), int(last or first, 16)))
        families.setdefault(family, []).append((font_file, spans))
    return families


def codes_for_style(kept, style_class):
    """The glyph codes this style needs: the content of every icon rule, on the style's own
    rules or an icon's rule that names no other style."""
    other_styles = [name for name in ICON_STYLES if name != style_class]
    codes = set()
    for selector, body in kept:
        match = CONTENT_CODE.search(body)
        if not match:
            continue
        names = CLASS_NAME.findall(selector)
        if any(name in other_styles for name in names):
            continue
        codes.add(int(match.group(1), 16))
    return codes


def style_codes(style_class, kept, families):
    """The codes of the glyphs a style's font holds: the icons in use that its kit fonts draw."""
    style = ICON_STYLES[style_class]
    codes = codes_for_style(kept, style_class)
    kit_codes = set()
    for _, spans in families[(style['family'], style['weight'])]:
        for first, last in spans:
            kit_codes.update(code for code in codes if first <= code <= last)
    return kit_codes


def styles_to_build(site_dir):
    """The kit and what to build from it: (kit pieces, kit size, classes in use, the styles in
    use that draw at least one of their icons and so get a font, kept rules, families)."""
    (font_faces, keyframes, rules), kit_bytes = read_kit()
    classes = used_classes(site_dir)
    kept = kept_rules(rules, classes)
    families = font_faces_by_family(font_faces)
    styles = []
    for style_class in used_styles(classes):
        if style_codes(style_class, kept, families):
            styles.append(style_class)
        else:
            print(f'Icons: {style_class} is in use but draws none of the icons named, so it gets no font.')
    return (font_faces, keyframes, rules), kit_bytes, classes, styles, kept, families


def build_font(files_and_spans, codes, out_path):
    """Writes one woff2 holding the glyphs for these codes, taken from the kit's split fonts.
    Answers the codes it found."""
    from fontTools.merge import Merger
    from fontTools.subset import Options, Subsetter
    from fontTools.ttLib import TTFont
    with tempfile.TemporaryDirectory() as work_dir:
        parts = []
        found = set()
        # backwards: where the kit's fonts overlap, as a redrawn icon's do, a browser takes the
        # last one declared
        for font_file, spans in reversed(files_and_spans):
            wanted = {code for code in codes if any(first <= code <= last for first, last in spans)}
            wanted -= found
            if not wanted:
                continue
            # the bounding boxes are kept as stored: a browser places a glyph by them, so
            # recalculating one moves its edges by a fraction of a pixel
            font = TTFont(os.path.join(KIT_DIR, 'webfonts', font_file), recalcBBoxes=False)
            present = wanted & set(font.getBestCmap())
            if not present:
                continue
            options = Options()
            options.layout_features = []
            options.name_IDs = ['*']
            options.notdef_outline = True
            subsetter = Subsetter(options=options)
            subsetter.populate(unicodes=sorted(present))
            subsetter.subset(font)
            font.flavor = None
            part_path = os.path.join(work_dir, f'{len(parts)}.ttf')
            font.save(part_path)
            parts.append(part_path)
            found |= present
        merged = Merger().merge(parts)
        merged.recalcBBoxes = False
        merged.flavor = 'woff2'
        merged.save(out_path)
    return found


def read_kit():
    """The kit's (font-faces, keyframes, rules)."""
    with open(KIT_CSS) as handle:
        css = handle.read()
    return split_kit(css), len(css)


def built_classes(out_dir):
    """The class names the output folder's built icon sheet holds, or None when it is missing."""
    css_path = os.path.join(out_dir, OUT_CSS_NAME)
    if not os.path.isfile(css_path):
        return None
    with open(css_path) as handle:
        return selector_classes(plain_rules(handle.read()))


def missing_fonts(out_dir, styles):
    """The styles among these whose built font is not in the output folder: ['fas']."""
    return [style_class for style_class in styles
            if not os.path.isfile(style_font_path(out_dir, style_class))]


def icon_names(names):
    """The icons among some class names, without the style and size classes: 'fa-sun, fa-tv'."""
    shown = sorted(name for name in names if name not in ICON_STYLES)
    return ', '.join(shown)


def check(site_dir, out_dir):
    """Reports whether the site names an icon the output folder's built sheet lacks; answers the
    exit status."""
    (_, _, kit_rules), _, used, styles, _, _ = styles_to_build(site_dir)
    kit_classes = selector_classes(kit_rules)
    in_kit = used & kit_classes
    not_in_kit = used - kit_classes
    built = built_classes(out_dir)
    in_use = len(in_kit - set(ICON_STYLES))
    style_list = ', '.join(styles) or 'none'
    if not_in_kit:
        print(f'Icons: not in the Font Awesome kit, so blank whatever is built: {icon_names(not_in_kit)}')
    if built is None:
        print(f'Icons: {OUT_CSS_NAME} is missing from {out_dir}; {in_use} icon class(es) to build in {style_list}.')
        return EXIT_NOT_BUILT
    new_names = (in_kit - built) - set(ICON_STYLES)
    new_styles = missing_fonts(out_dir, styles)
    if not new_names and not new_styles:
        print(f'Icons: {in_use} icon classes named by the site in {style_list}, all built into {OUT_CSS_NAME}.')
        return EXIT_NOTHING_NEW
    if new_styles:
        print(f'Icons: style(s) with no font built yet: {", ".join(new_styles)}')
    if new_names:
        print(f'Icons: {in_use} icon classes named by the site, {len(new_names)} not built yet: {icon_names(new_names)}')
    return EXIT_NOT_BUILT


def build(site_dir, out_dir):
    """Builds the site's icon sheet and fonts into the output folder, making its styles and fonts
    folders when missing; the old files stay until all are written, so a failed build leaves the
    folder as it was."""
    (_, keyframes, rules), kit_bytes, classes, styles, kept, families = styles_to_build(site_dir)
    built = built_classes(out_dir) or set()
    new_names = ((classes & selector_classes(rules)) - built) - set(ICON_STYLES)
    new_styles = missing_fonts(out_dir, styles)
    os.makedirs(os.path.dirname(os.path.join(out_dir, OUT_CSS_NAME)), exist_ok=True)
    os.makedirs(os.path.join(out_dir, OUT_FONT_DIR_NAME), exist_ok=True)
    print(f'Icons: building {", ".join(styles) or "no styles"}')
    if new_styles:
        print(f'Icons: with new style(s): {", ".join(new_styles)}')
    if new_names:
        print(f'Icons: with {len(new_names)} new: {icon_names(new_names)}')
    out_css = os.path.join(out_dir, OUT_CSS_NAME)
    written = []
    try:
        build_files(out_dir, styles, kept, keyframes, families, written)
        for temp_path, out_path in written:
            os.replace(temp_path, out_path)
        remove_unused_fonts(out_dir, styles)
    finally:
        # what a failed build left behind, so it is not deployed
        for temp_path, _ in written:
            if os.path.exists(temp_path):
                os.remove(temp_path)
    print(f'Icons: {OUT_CSS_NAME} {len(kept)} rules, {os.path.getsize(out_css)} bytes, '
          f'from {len(rules)} rules, {kit_bytes} bytes')
    return EXIT_NOTHING_NEW


def remove_unused_fonts(out_dir, styles):
    """Removes the output folder's built font of a style the site no longer uses."""
    for style_class in ICON_STYLES:
        font_path = style_font_path(out_dir, style_class)
        if style_class not in styles and os.path.isfile(font_path):
            os.remove(font_path)
            print(f'Icons: removed {ICON_STYLES[style_class]["font"]}, as no page uses {style_class}')


def build_files(out_dir, styles, kept, keyframes, families, written):
    """Writes a font per style in use and the sheet beside where they go, as .tmp files, noting
    each in written as (temp path, final path)."""
    out_css = os.path.join(out_dir, OUT_CSS_NAME)
    faces = []
    for style_class in styles:
        style = ICON_STYLES[style_class]
        style_faces = families[(style['family'], style['weight'])]
        kit_codes = style_codes(style_class, kept, families)
        out_font = style_font_path(out_dir, style_class)
        temp_font = f'{out_font}.tmp'
        written.append((temp_font, out_font))
        found = build_font(style_faces, kit_codes, temp_font)
        faces.append(
            f'@font-face{{font-family:"{style["family"]}";font-style:normal;'
            f'font-weight:{style["weight"]};font-display:block;'
            f'src:url(../fonts/{style["font"]}) format("woff2");unicode-range:{ICON_UNICODE_RANGE}}}')
        missing = kit_codes - found
        if missing:
            print(f'Icons: {style["font"]} has no glyph for {sorted(hex(code) for code in missing)}')
        print(f'Icons: {style["font"]} {len(found)} glyphs, {os.path.getsize(temp_font)} bytes')
    text = ('/* Built by www/fontawesome/build-icons.py. Font Awesome Pro 5.15.2 by @fontawesome '
            '- https://fontawesome.com License - https://fontawesome.com/license */\n')
    text += ''.join(faces) + keyframes
    text += ''.join(f'{selector}{{{body}}}' for selector, body in kept) + '\n'
    temp_css = f'{out_css}.tmp'
    written.append((temp_css, out_css))
    with open(temp_css, 'w') as handle:
        handle.write(text)


def main():
    parser = argparse.ArgumentParser(description='Builds the Automate site\'s icons.')
    parser.add_argument('--site', default=DEFAULT_SITE_DIR, help='the site folder to read')
    parser.add_argument('--out', required=True, help='the folder to write styles/ and fonts/ into, outside the site')
    parser.add_argument('--check', action='store_true', help='only report whether an icon is not built into --out yet')
    arguments = parser.parse_args()
    site_dir = os.path.abspath(arguments.site)
    out_dir = os.path.abspath(arguments.out)
    # the built files live only outside the repo, so a build never lands in the site itself
    if os.path.commonpath([site_dir, out_dir]) == site_dir:
        print(f'Icons: --out {out_dir} is inside the site {site_dir}; build somewhere outside it, such as /tmp.')
        return EXIT_FAILED
    # it notes every font table it drops, of which there are many and none are wanted
    logging.getLogger('fontTools.subset').setLevel(logging.ERROR)
    try:
        if arguments.check:
            return check(site_dir, out_dir)
        return build(site_dir, out_dir)
    except ImportError as error:
        missing_module = error.name or str(error)
        print(f'Icons: {missing_module} is not installed; on mgmt its installer adds '
              f'python3-fonttools and python3-brotli.')
    except (OSError, AttributeError, ValueError) as error:
        print(f'Icons: failed: {error}')
    return EXIT_FAILED


if __name__ == '__main__':
    sys.exit(main())
