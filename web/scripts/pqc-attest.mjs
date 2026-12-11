import {runAttestationCli} from '../lib/ops/attestationCli.js';
import factory from '../services/attestationEnvironment.js';
const deadline=setTimeout(()=>process.exit(1),115000);deadline.unref();
runAttestationCli('videosite',factory.createVideoAttestationEnvironment).then(ok=>{clearTimeout(deadline);process.exitCode=ok?0:1;},()=>{clearTimeout(deadline);process.exitCode=1;});
