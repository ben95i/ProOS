// outputsettings.cpp — the power limit and rotation (see outputsettings.h)

#include "outputsettings.h"

#include <algorithm>
#include <iostream>

#include "textparse.h"

namespace {

constexpr int POWER_LIMIT_MIN = 1;
constexpr int POWER_LIMIT_MAX = 255;
constexpr int DEGREES_PER_TURN = 360;

// True for 0, 90, 180 and 270.
bool isRightAngle(int rotationDegrees) {
    return rotationDegrees == 0 || rotationDegrees == 90 || rotationDegrees == 180 || rotationDegrees == 270;
}

}  // namespace

OutputSettings parseOutputSettings(const std::string& powerLimitText, const std::string& rotationText) {
    OutputSettings settings;

    if (powerLimitText.empty() == false) {
        int parsedLimit = POWER_LIMIT_MAX;
        if (parseWholeNumber(powerLimitText, parsedLimit) == true) {
            const int clampedLimit = std::clamp(parsedLimit, POWER_LIMIT_MIN, POWER_LIMIT_MAX);
            settings.powerLimitScale = static_cast<float>(clampedLimit) / 255.0f;
        } else {
            std::cerr << "Invalid power limit '" << powerLimitText << "', using 255\n";
        }
    }

    if (rotationText.empty() == false) {
        int parsedRotation = 0;
        if (parseWholeNumber(rotationText, parsedRotation) == true) {
            const int wrappedRotation = parsedRotation % DEGREES_PER_TURN;
            const int positiveRotation = (wrappedRotation + DEGREES_PER_TURN) % DEGREES_PER_TURN;
            if (isRightAngle(positiveRotation) == true) {
                settings.rotationDegrees = positiveRotation;
            } else {
                std::cerr << "Rotation must be 0/90/180/270, using 0\n";
            }
        }
    }
    return settings;
}
