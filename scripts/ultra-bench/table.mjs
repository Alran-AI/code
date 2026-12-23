/** Results as a table. The number of trials is always next to the numbers, and so is their spread. */

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const spread = (values, show) => {
  const [low, high] = [Math.min(...values), Math.max(...values)];
  return low === high ? show(low) : `${show(mean(values))} (${show(low)} to ${show(high)})`;
};

export function table(lines) {
  const groups = Map.groupBy(lines, ({ task, arm, without }) => [task, without ? `${arm} without ${without}` : arm].join('|'));
  const rows = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, trials]) => {
    const of = (key) => trials.map((trial) => Number(trial[key]) || 0);
    return [
      ...name.split('|'),
      String(trials.length),
      spread(of('score'), (value) => `${(value * 100).toFixed(1)} %`),
      `${trials.filter(({ solved }) => solved).length} of ${trials.length}`,
      spread(of('usd'), (value) => `$${value.toFixed(2)}`),
      spread(of('tokens'), (value) => `${(value / 1e6).toFixed(2)}M`),
      spread(of('minutes'), (value) => `${value.toFixed(0)} min`),
      spread(of('help'), (value) => String(Math.round(value * 10) / 10)),
    ];
  });
  const head = ['Task', 'Contestant', 'Trials', 'Score', 'Fully solved', 'Cost', 'Tokens', 'Time', 'Times a person had to help'];
  return [head, head.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n');
}
