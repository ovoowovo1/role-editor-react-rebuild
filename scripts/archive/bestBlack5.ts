import fs from 'node:fs';
import { noExtraArtifacts } from '../src/lib/conversion/black-fill-v2/qualityValidator';
const root = 'reports/black-fill-visuals/V42/';
for (const id of ['hat', 'egg', 'irregular']) {
  const read = (key: string) => JSON.parse(fs.readFileSync(root + id + '-' + key + '.json', 'utf8'));
  const baseline = read('finish');
  const choices = ['v5clear', 'finish', 'v5gpu', 'v5fit', 'v5browser', 'v5multi', 'v5patch', 'v5cnn', 'v5joint', 'v5last']
    .filter(key => fs.existsSync(root + id + '-' + key + '.json'))
    .map(key => ({ key, result: read(key) }))
    .filter(({ result: r }) => r.decorations.length === 25 && noExtraArtifacts(baseline, r))
    .sort((a, b) => b.result.coveredRatio - a.result.coveredRatio);
  const winner = choices[0];
  console.log(id, winner.key, winner.result.coveredRatio);
  fs.writeFileSync(root + id + '-v5best.json', JSON.stringify(winner.result));
}
