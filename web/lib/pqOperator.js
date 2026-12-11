'use strict';
const { runOperatorMain } = require('./pqc/operatorMain.js');
const { createOperatorEnvironment } = require('./pqOperatorEnvironment.js');
void runOperatorMain('videosite', createOperatorEnvironment);
