// outputsettings.h — the power limit and rotation, for either output
//
// Both come from the command line (rpi_ledmaxbright and rpi_ledgridrotate in a
// module's boot.sh); a missing or unreadable one keeps its default:
//
//   OutputSettings settings = parseOutputSettings("40", "180");
//   settings.powerLimitScale -> 40 / 255.0f, settings.rotationDegrees -> 180

#pragma once

#include <string>

struct OutputSettings {
    // 1-255 as a share of full output: scales the light, under the brightness.
    float powerLimitScale = 1.0f;
    // 0, 90, 180 or 270: the picture turned clockwise on the display.
    int rotationDegrees = 0;
};

// Reads the power limit (1-255, default 255) and the rotation (a right angle,
// default 0), saying why when one cannot be used; an empty text is the default.
OutputSettings parseOutputSettings(const std::string& powerLimitText, const std::string& rotationText);
