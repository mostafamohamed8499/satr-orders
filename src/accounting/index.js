/* Satr accounting core (pure, no I/O). Ported from Footed's packages/core. */
'use strict';
module.exports = {
  ...require('./money'),
  ...require('./entry'),
  ...require('./reports'),
  ...require('./backup'),
};
