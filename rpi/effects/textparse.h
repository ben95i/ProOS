// textparse.h — reading numbers from the command line and the control API

#pragma once

#include <exception>
#include <string>

// Reads a whole number as std::stoi does: leading spaces and trailing text are
// allowed, a value out of int's range is not. False, with `value` untouched,
// when the text does not start with a number.
//   parseWholeNumber("40", value) -> true, value 40
//   parseWholeNumber("12abc", value) -> true, value 12
//   parseWholeNumber("x", value) -> false
inline bool parseWholeNumber(const std::string& text, int& value) {
    try {
        const int parsedValue = std::stoi(text);
        value = parsedValue;
        return true;
    } catch (const std::exception&) {
        return false;
    }
}
