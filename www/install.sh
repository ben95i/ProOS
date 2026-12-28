#!/bin/bash

## Install the Automate node API and minify the website, on the server and every Pi
##   bash install.sh /tmp/config/nodeapi /opt/nodeapi /var/www/html
##
## Run by automate/config/installer.sh and rpi/config/installer.sh once the site has been
## copied into the site folder (and, on a Pi, its core/opts.js edited). Three steps:
##   1. Node API: every new or changed file in the staged API folder is copied into the
##      installed one, and an installed file the staged folder no longer has is deleted,
##      so the installed API always matches the deploy. Left alone in the installed folder:
##      node_modules, dotfiles (.deps.hash; macOS ._* metadata is not deployed either) and
##      package-lock.json, which npm install makes there.
##   2. API dependencies: npm install, only when package.json or package-lock.json changed
##      since the last install (their checksum is kept in .deps.hash).
##   3. Website: minifies the site's JS and CSS in place (only files whose source changed
##      since the last deploy) and combines its stylesheets into one.
## Steps 1 and 3 each print a table of what they changed.

stagedApiDir="$1"
apiDir="$2"
siteDir="$3"

## Minify cache
## The cache mirrors the site layout twice:
##   $MINCACHE/src/<path>  the file exactly as it arrived last deploy
##   $MINCACHE/min/<path>  the minified output produced from it
## Changed  = new file differs from its src/ copy
## Removed  = a src/ entry with nothing at the matching path in the site folder
## The compressors' options are kept in $MINCACHE/options.txt; when they change,
## every stored output is dropped, so each file is compressed again with them.
MINCACHE="/opt/www-mincache"
MIN_SRCDIR="$MINCACHE/src"
MIN_OUTDIR="$MINCACHE/min"
MIN_OPTIONS_FILE="$MINCACHE/options.txt"
# --mangle shortens local names only: top-level and exported names stay as written
JS_MIN_OPTIONS=(--warn --compress --mangle)
MIN_OPTIONS="uglifyjs ${JS_MIN_OPTIONS[*]} | yui-compressor"
CSS_COMBINED="styles/site.css"
WWW_NAME="www-data"
WWW_GROUP="www-data"
REPORT_RULE='--------------------------------------------------------------------'

## Prints one row of a report table, sizes given in bytes or "-" for none. The third
## column is the change (after - before, signed) for "change", the saving (before - after)
## for "saved", or "-" for "none":
##   REPORT_ROW controller.js 42188 42905 changed change
##   ->  controller.js                    41.2       41.9       +0.7  changed
REPORT_ROW() {
  awk -v fileName="$1" -v beforeBytes="$2" -v afterBytes="$3" -v fileStatus="$4" -v changeMode="$5" 'BEGIN {
    beforeText = "-"
    afterText = "-"
    changeText = "-"
    if (beforeBytes != "-") beforeText = sprintf("%.1f", beforeBytes / 1024)
    if (afterBytes != "-") afterText = sprintf("%.1f", afterBytes / 1024)
    if (beforeBytes != "-" && afterBytes != "-" && changeMode != "none") {
      if (changeMode == "saved") {
        changeBytes = beforeBytes - afterBytes
      } else {
        changeBytes = afterBytes - beforeBytes
      }
      changeKb = changeBytes / 1024
      if (changeKb > -0.05 && changeKb < 0.05) changeKb = 0
      if (changeMode == "saved") {
        changeText = sprintf("%.1f", changeKb)
      } else {
        changeText = sprintf("%+.1f", changeKb)
      }
    }
    printf "%-26s %10s %10s %10s %8s\n", fileName, beforeText, afterText, changeText, fileStatus }'
}

## Prints a report table's heading, its rows and the rule under them; the caller prints
## the total after it:
##   PRINT_REPORT 'CHANGE KB' "$apiRows"
PRINT_REPORT() {
  local changeHeading="$1"
  local reportRows="$2"
  printf '%-26s %10s %10s %10s %8s\n' 'FILE' 'BEFORE KB' 'AFTER KB' "$changeHeading" 'STATUS'
  printf -- '%s\n' "$REPORT_RULE"
  printf '%s' "$reportRows"
  printf -- '%s\n' "$REPORT_RULE"
}

## Lists the API's files under a folder, one relative path per line, sorted:
##   API_FILE_LIST /opt/nodeapi  ->  controller.js, server.js, ...
API_FILE_LIST() {
  local listDir="$1"
  find "$listDir" -path "$listDir/node_modules" -prune -o -type f ! -name '.*' -printf '%P\n' | sort
}

## Copies one staged API file into the installed folder, making its folder if needed:
##   API_COPY_FILE controller.js  ->  0 when copied
API_COPY_FILE() {
  local relPath="$1"
  local targetFile="$apiDir/$relPath"
  mkdir -p "${targetFile%/*}"
  cp -f "$stagedApiDir/$relPath" "$targetFile"
}

## Installs the staged API into the API folder and prints a table of the new, changed and
## deleted files. A staged folder without server.js is a failed or empty deploy: installing
## it would delete the whole API, so nothing is touched and it returns 1:
##   INSTALL_API  ->  0 when installed
INSTALL_API() {
  local reportRows=''
  local totalBefore=0
  local totalAfter=0
  local newCount=0
  local changedCount=0
  local deletedCount=0
  local unchangedCount=0
  local relPath stagedFile installedFile sizeBefore sizeAfter fileStatus rowBefore

  if [ ! -f "$stagedApiDir/server.js" ]; then
    echo "No node API in $stagedApiDir, $apiDir left as it is."
    return 1
  fi
  mkdir -p "$apiDir"

  echo "Installing node API files."

  ## New and changed files
  while IFS= read -r relPath; do
    stagedFile="$stagedApiDir/$relPath"
    installedFile="$apiDir/$relPath"
    sizeAfter=$(wc -c < "$stagedFile")
    if [ ! -f "$installedFile" ]; then
      sizeBefore=0
      fileStatus="new"
      rowBefore="-"
    elif cmp -s "$stagedFile" "$installedFile"; then
      sizeBefore=$sizeAfter
      unchangedCount=$(( unchangedCount + 1 ))
      totalBefore=$(( totalBefore + sizeBefore ))
      totalAfter=$(( totalAfter + sizeAfter ))
      continue
    else
      sizeBefore=$(wc -c < "$installedFile")
      fileStatus="changed"
      rowBefore=$sizeBefore
    fi
    if API_COPY_FILE "$relPath"; then
      if [ "$fileStatus" = "new" ]; then
        newCount=$(( newCount + 1 ))
      else
        changedCount=$(( changedCount + 1 ))
      fi
    else
      # the installed file (if any) stays as it was
      fileStatus="failed"
      if [ -f "$installedFile" ]; then
        sizeAfter=$(wc -c < "$installedFile")
      else
        sizeAfter=0
      fi
    fi
    reportRows+=$(REPORT_ROW "$relPath" "$rowBefore" "$sizeAfter" "$fileStatus" change)$'\n'
    totalBefore=$(( totalBefore + sizeBefore ))
    totalAfter=$(( totalAfter + sizeAfter ))
  done < <(API_FILE_LIST "$stagedApiDir")

  ## Files no longer deployed
  while IFS= read -r relPath; do
    [ "$relPath" = "package-lock.json" ] && continue
    [ -e "$stagedApiDir/$relPath" ] && continue
    installedFile="$apiDir/$relPath"
    sizeBefore=$(wc -c < "$installedFile")
    totalBefore=$(( totalBefore + sizeBefore ))
    if rm -f "$installedFile"; then
      deletedCount=$(( deletedCount + 1 ))
      reportRows+=$(REPORT_ROW "$relPath" "$sizeBefore" "-" "deleted" change)$'\n'
    else
      totalAfter=$(( totalAfter + sizeBefore ))
      reportRows+=$(REPORT_ROW "$relPath" "$sizeBefore" "$sizeBefore" "failed" change)$'\n'
    fi
  done < <(API_FILE_LIST "$apiDir")

  ## Report
  if [ -z "$reportRows" ]; then
    echo "No changes in node API files."
    return 0
  fi
  PRINT_REPORT 'CHANGE KB' "$reportRows"
  REPORT_ROW "TOTAL" "$totalBefore" "$totalAfter" "" change
  printf '%d changed, %d new, %d deleted, %d unchanged\n' \
    "$changedCount" "$newCount" "$deletedCount" "$unchangedCount"
  return 0
}

## Runs npm install in the API folder when package.json or package-lock.json changed since
## the last install, or node_modules is missing:
##   INSTALL_API_DEPENDENCIES
INSTALL_API_DEPENDENCIES() {
  local hashFile="$apiDir/.deps.hash"
  local packageChecksum
  packageChecksum=$(cat "$apiDir/package.json" "$apiDir/package-lock.json" 2>/dev/null | sha256sum | cut -d' ' -f1)
  if [ -d "$apiDir/node_modules" ] && [ "$packageChecksum" = "$(cat "$hashFile" 2>/dev/null)" ]; then
    echo "API dependencies unchanged, skipping npm install"
    return 0
  fi
  echo "API dependencies changed, installing..."
  ( cd "$apiDir" && npm install )
  echo "$packageChecksum" > "$hashFile"
}

## Minifies the site's *.js, main.js and the modules in its core, apps and rooms folders
## (all but core/opts.js, which stays as written so an installer can rewrite its lines
## with sed), and styles/*.css in place, reusing the cached output of
## each file unchanged since the last deploy, and prints a table of what it compressed,
## failed on or dropped from the cache:
##   MINIFY_SITE
MINIFY_SITE() {
  local beforeTotal=0
  local afterTotal=0
  local runCount=0
  local reusedCount=0
  local removedCount=0
  local reportRows=''
  local minFile minName minSrc minOut sizeBefore sizeAfter compressStatus oldFile

  mkdir -p "$MINCACHE"
  if [ "$(cat "$MIN_OPTIONS_FILE" 2>/dev/null)" != "$MIN_OPTIONS" ]; then
    rm -rf "$MIN_OUTDIR"
    printf '%s\n' "$MIN_OPTIONS" > "$MIN_OPTIONS_FILE"
  fi
  mkdir -p "$MIN_SRCDIR" "$MIN_OUTDIR"

  echo "Compressing website components."

  for minFile in "$siteDir"/styles/*.css "$siteDir"/*.js "$siteDir"/core/*.js \
                 "$siteDir"/apps/*.js "$siteDir"/rooms/*.js; do
    [ -e "$minFile" ] || continue
    case "$minFile" in *.min.js|*.min.css|*/"$CSS_COMBINED"|*/opts.js) continue ;; esac

    minName="${minFile#"$siteDir"/}"
    minSrc="$MIN_SRCDIR/$minName"
    minOut="$MIN_OUTDIR/$minName"
    sizeBefore=$(wc -c < "$minFile")

    if cmp -s "$minFile" "$minSrc" && [ -f "$minOut" ]; then
      # Byte-identical to the last deploy - reuse the stored output silently.
      cp -f "$minOut" "$minFile"
      chmod 644 "$minFile"
      sizeAfter=$(wc -c < "$minFile")
      reusedCount=$(( reusedCount + 1 ))
      beforeTotal=$(( beforeTotal + sizeBefore ))
      afterTotal=$(( afterTotal + sizeAfter ))
      continue
    fi

    # Back up the pristine source before the compressor overwrites it.
    runCount=$(( runCount + 1 ))
    mkdir -p "${minSrc%/*}" "${minOut%/*}"
    cp -f "$minFile" "$minSrc"

    case "$minFile" in
      *.css) yui-compressor "$minFile" > "$minFile.tmp" ;;
      *)     uglifyjs "${JS_MIN_OPTIONS[@]}" --output "$minFile.tmp" -- "$minFile" ;;
    esac
    compressStatus=$?

    if [ "$compressStatus" -eq 0 ] \
       && [ -s "$minFile.tmp" ] \
       && [ "$(wc -c < "$minFile.tmp")" -lt "$sizeBefore" ]; then
      mv -f "$minFile.tmp" "$minFile"
      chmod 644 "$minFile"
      sizeAfter=$(wc -c < "$minFile")
      cp -f "$minFile" "$minOut"
      reportRows+=$(REPORT_ROW "$minName" "$sizeBefore" "$sizeAfter" "minified" saved)$'\n'
    else
      if [ "$compressStatus" -eq 0 ] && [ -s "$minFile.tmp" ]; then
        # Compressor ran fine, output just wasn't smaller - store the original
        # as its own output so the next deploy skips it too. Not reported.
        cp -f "$minFile" "$minOut"
      else
        # No output stored, so the next deploy retries and reports it again.
        # The src/ copy stays, so it is not mistaken for a removed file.
        rm -f "$minOut"
        reportRows+=$(REPORT_ROW "$minName" "$sizeBefore" "$sizeBefore" "failed" none)$'\n'
      fi
      rm -f "$minFile.tmp"
      sizeAfter=$sizeBefore
    fi

    beforeTotal=$(( beforeTotal + sizeBefore ))
    afterTotal=$(( afterTotal + sizeAfter ))
  done

  # Anything still in the backup but no longer in the deploy has been removed:
  # drop its stored source and minified copy, and report the size that went away.
  for oldFile in "$MIN_SRCDIR"/styles/*.css "$MIN_SRCDIR"/*.js "$MIN_SRCDIR"/core/*.js \
                 "$MIN_SRCDIR"/apps/*.js "$MIN_SRCDIR"/rooms/*.js; do
    [ -e "$oldFile" ] || continue
    minName="${oldFile#"$MIN_SRCDIR"/}"
    [ -e "$siteDir/$minName" ] && continue
    sizeBefore=$(wc -c < "$oldFile")
    rm -f "$oldFile" "$MIN_OUTDIR/$minName"
    removedCount=$(( removedCount + 1 ))
    reportRows+=$(REPORT_ROW "$minName" "$sizeBefore" "-" "removed" none)$'\n'
  done

  if [ -z "$reportRows" ]; then
    echo "No changes in website components."
    return 0
  fi
  PRINT_REPORT 'SAVED KB' "$reportRows"
  awk -v beforeBytes="$beforeTotal" -v afterBytes="$afterTotal" -v runCount="$runCount" \
      -v reusedCount="$reusedCount" -v removedCount="$removedCount" 'BEGIN {
    savedBytes = beforeBytes - afterBytes
    savedPercent = 0
    if (beforeBytes > 0) savedPercent = savedBytes * 100 / beforeBytes
    savedKb = savedBytes / 1024
    if (savedKb > -0.05 && savedKb < 0.05) savedKb = 0
    printf "%-26s %10.1f %10.1f %10.1f   (%.1f%% smaller)\n", \
      "TOTAL", beforeBytes / 1024, afterBytes / 1024, savedKb, savedPercent
    printf "%d changed file(s) compressed, %d reused from cache, %d removed\n", \
      runCount, reusedCount, removedCount }'
}

## Combines the page's stylesheets into one, in the order index.html links them, so a page
## load revalidates one file in place of twenty. If a linked sheet is missing or empty,
## or the page already links the combined file, the page is left as it is:
##   COMBINE_STYLESHEETS
COMBINE_STYLESHEETS() {
  local pageFile="$siteDir/index.html"
  local combinedFile="$siteDir/$CSS_COMBINED"
  local cssLinks cssLink allFound
  cssLinks=$(grep -o 'href="styles/[^"]*\.css"' "$pageFile" | sed 's/^href="//; s/"$//')
  allFound=1
  if [ -z "$cssLinks" ]; then
    allFound=0
  fi
  : > "$combinedFile.tmp"
  for cssLink in $cssLinks; do
    if [ "$cssLink" = "$CSS_COMBINED" ] || [ ! -s "$siteDir/$cssLink" ]; then
      allFound=0
      break
    fi
    cat "$siteDir/$cssLink" >> "$combinedFile.tmp"
    echo >> "$combinedFile.tmp"
  done
  if [ "$allFound" -ne 1 ]; then
    rm -f "$combinedFile.tmp"
    return 0
  fi
  mv -f "$combinedFile.tmp" "$combinedFile"
  chmod 644 "$combinedFile"
  awk -v combined="$CSS_COMBINED" '
    /href="styles\/[^"]*\.css"/ {
      if (written != 1) {
        print "  <link href=\"" combined "\" rel=\"stylesheet\" type=\"text/css\">"
        written = 1
      }
      next
    }
    { print }' "$pageFile" > "$pageFile.tmp"
  # written through, so the page keeps its owner and mode
  cat "$pageFile.tmp" > "$pageFile"
  rm -f "$pageFile.tmp"
}

## Check the folders
if [ -z "$stagedApiDir" ] || [ -z "$apiDir" ] || [ "$apiDir" = "/" ] \
   || [ -z "$siteDir" ] || [ "$siteDir" = "/" ]; then
  echo "Usage: install.sh <staged API folder> <API install folder> <site folder>"
  exit 1
fi
installStatus=0

## Node API
if INSTALL_API; then
  INSTALL_API_DEPENDENCIES
else
  installStatus=1
fi

## Website
if [ -f "$siteDir/index.html" ]; then
  MINIFY_SITE
  COMBINE_STYLESHEETS
  chown -R "$WWW_NAME":"$WWW_GROUP" "$siteDir"/styles/*.css
  chown -R "$WWW_NAME":"$WWW_GROUP" "$siteDir"/*.js
  chown -R "$WWW_NAME":"$WWW_GROUP" "$siteDir"/core/*.js
  chown -R "$WWW_NAME":"$WWW_GROUP" "$siteDir"/apps/*.js
  chown -R "$WWW_NAME":"$WWW_GROUP" "$siteDir"/rooms/*.js
else
  echo "No website in $siteDir, nothing minified."
  installStatus=1
fi

exit $installStatus
