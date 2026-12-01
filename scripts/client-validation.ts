import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assessChange } from '../runners/continuing-qualification';
import { checkFiling, documentBytes, httpFilings, parseSelection, prepareCopy, readableCopy, retainedMaster, verifiedMaster, sha256, verifyCopy, verifyPriorEdition } from '../runners/client-validation';

const usage = [
  'prepare MASTER SELECTION.json NEW-COPY.json',
  'render MASTER SELECTION.json NEW-COPY.md',
  'verify MASTER SELECTION.json COPY.json',
  'filing MASTER SELECTION.json COPY.json PROJECT-UUID (trusted VALIDATION_TMF_ORIGIN and VALIDATION_TMF_TOKEN)',
  'delivery MASTER SELECTION.json COPY.json PROJECT-UUID DELIVERY.json',
  'change PREDECESSOR-MASTER CANDIDATE-MASTER [PREDECESSOR-BASELINE.json CANDIDATE-BASELINE.json]',
  'history OLD-MASTER OLD-SELECTION OLD-COPY NEW-MASTER NEW-SELECTION NEW-COPY',
].join('\n');
const json = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
function writeNewCopy(file: string, master: string, bytes: Buffer) {
  const parent = fs.realpathSync(path.dirname(path.resolve(file))), sealed = fs.realpathSync(master);
  const inside = path.relative(sealed, parent);
  if (inside === '' || (!path.isAbsolute(inside) && inside.split(path.sep)[0] !== '..')) throw new Error('Choose a destination outside the sealed master.');
  const target = path.join(parent,path.basename(file)), staged = path.join(parent,'.validation-copy-' + randomUUID());
  fs.writeFileSync(staged, bytes, {flag:'wx', mode:0o600});
  try { fs.linkSync(staged,target); } finally { fs.unlinkSync(staged); }
}
export async function main(args: string[]) {
  const [command, master, selectionFile, copyFile, projectId] = args;
  if (command === 'history' && args.length === 7) {
    const edition = (index:number) => ({directory:args[index],selection:parseSelection(json(args[index+1])),bytes:fs.readFileSync(args[index+2])});
    return verifyPriorEdition(edition(1),edition(4));
  }
  if (command === 'change' && (args.length === 3 || args.length === 5)) {
    return assessChange(master,selectionFile,copyFile ? json(copyFile) : undefined,projectId ? json(projectId) : undefined);
  }
  if (!['prepare','render','verify','filing','delivery'].includes(command) || args.length !== (command === 'delivery' ? 6 : command === 'filing' ? 5 : 4)) throw new Error(usage);
  const selection = parseSelection(json(selectionFile));
  if (command === 'prepare' || command === 'render') {
    const copy = prepareCopy(master,selection);
    const bytes = command === 'render' ? readableCopy(copy) : documentBytes(copy);
    writeNewCopy(copyFile,master,bytes);
    return {status:'prepared-for-document-control', editionId: selection.editionId, sha256: sha256(bytes)};
  }
  const bytes = fs.readFileSync(copyFile);
  if (command === 'verify') {
    const checked = verifyCopy(bytes, master, selection);
    return {status:'verified-copy-bytes', sha256: checked.sha256, parentManifestSha256: checked.copy.parent.manifestSha256};
  }
  const manifest=verifiedMaster(retainedMaster,master).manifest;
  if (manifest.inputs.some(i=>i.role==='controlled-qualification')) {
    if (!manifest.target?.baseUrl) throw new Error('No controlled filing target.');
    const {controlledDestination}=await import('../runners/controlled-qualification-cli');
    controlledDestination(master,manifest.target.baseUrl);
  }
  return checkFiling(master,bytes,selection,projectId,httpFilings(process.env.VALIDATION_TMF_ORIGIN ?? '',process.env.VALIDATION_TMF_TOKEN ?? ''),new Date(),
    undefined, command === 'delivery' ? json(args[5]) : undefined);
}
if (require.main === module) main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result,null,2)))
  .catch(error => { console.error(error instanceof Error ? error.message : 'Validation operation failed.'); process.exitCode=1; });
