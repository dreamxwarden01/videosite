'use strict';

function readProtocolVersion(value) {
    if (value === undefined || value === '1') return 1;
    if (value === '2') return 2;
    throw new Error('Invalid SSO_BACKCHANNEL_PROTOCOL; use 1 or 2.');
}

// Capture once per process. Selecting v2 is an operator decision coordinated
// with the peer; transport failure never changes the accepted protocol floor.
const BACKCHANNEL_PROTOCOL = readProtocolVersion(process.env.SSO_BACKCHANNEL_PROTOCOL);
module.exports = { BACKCHANNEL_PROTOCOL, readProtocolVersion };
