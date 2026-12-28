"use strict";

/**
 * Devora AI server entry point.
 *
 * The application bootstrap, HTTP health endpoints, Neon initialization,
 * and WhatsApp lifecycle are implemented in src/index.js. Keeping this
 * root entry point allows hosts and tools that expect index.js at the
 * repository root to start the same application.
 */

require("./src/index");
