"use strict";
// devLoop shard: make integrate, the make dev-ship bash 4 guard, and make check and bump.sh (the suite body is devLoop.helpers.js; each shard builds its own fixture world, and the shards run in parallel).
require("./devLoop.helpers")(["integrate"]);
