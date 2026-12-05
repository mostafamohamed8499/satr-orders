/* Satr accounting core (pure, no I/O). */
'use strict';
module.exports = {
  ...require('./money'),
  ...require('./entry'),
  ...require('./reports'),
  ...require('./backup'),
};
