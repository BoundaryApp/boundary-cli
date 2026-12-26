import { enterJsonMode, emitJson } from '../../src/utils/json-output';
import { localSpawn } from '../../src/utils/local-exec';

enterJsonMode();
console.log('console line');
await localSpawn('node', ['-e', "console.log('child')"]);
emitJson({ done: true });
