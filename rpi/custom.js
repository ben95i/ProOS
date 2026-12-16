//// Automate Pi API - Module Routes (none) ////
//
// The base Pi has no commands of its own. A module with commands ships its own
// config/custom.js (brpi, ledwall), which its installer copies over this one, with
// the same export: registerCustomRoutes(app), adding the module's routes through
// registerCommandRoute() (apiroutes.js).

/**
 * Adds the module's routes to the app: none on a Pi without commands.
 * @param {object} app - the express app
 */
function registerCustomRoutes(app) {
}

module.exports = { registerCustomRoutes };
