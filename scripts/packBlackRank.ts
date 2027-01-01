/** Run after comparing synthetic and benchmark scores, not at application startup. */
import fs from 'node:fs';
const root = 'reports/black-fill-visuals/';
const read = (name: string) => JSON.parse(fs.readFileSync(root + name + '.json', 'utf8'));
const { scores, trees, intercept, selected } = read('ranker');
const cases = ['hat', 'egg', 'ribbon', 'concave', 'irregular'];
const gain = cases.reduce((n, id) => n + read(id + '-v4-ml').coveredRatio - read(id + '-v4-graph').coveredRatio, 0);
if (selected !== 'boosting' || scores.boosting <= scores.geometry || gain <= 0) throw Error('Keep geometry-only model');
const compact = trees.map((r: number[]) => JSON.stringify(r)).join(',\n    ');
fs.writeFileSync('src/lib/conversion/black-fill-v2/rankWeights.json', '{\n  "intercept": ' + intercept + ',\n  "trees": [\n    ' + compact + '\n  ]\n}\n');
