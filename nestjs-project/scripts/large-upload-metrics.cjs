// Executed inside each isolated container; no request data or secrets collected.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const read = (name) => fs.readFileSync(`/sys/fs/cgroup/${name}`, 'utf8');
const fields = (name) =>
  Object.fromEntries(
    read(name)
      .trim()
      .split('\n')
      .map((line) => {
        const [key, value] = line.trim().split(/\s+/);
        return [key, Number(value)];
      }),
  );
const net = fs
  .readFileSync('/proc/net/dev', 'utf8')
  .split('\n')
  .filter((line) => /^\s*eth\d+:/.test(line));
let networkBytes = 0;
for (const line of net) {
  const values = line.split(':')[1].trim().split(/\s+/).map(Number);
  networkBytes += values[0] + values[8];
}
console.log(
  JSON.stringify({
    at: Date.now(),
    anonBytes: fields('memory.stat').anon,
    memoryBytes: Number(read('memory.current')),
    cpuUsec: fields('cpu.stat').usage_usec,
    oom: fields('memory.events').oom_kill,
    networkBytes,
    temporaryBytes:
      process.argv[2] === 'worker'
        ? Number(
            execFileSync('du', ['-sb', '/var/tmp/streamtube'], {
              encoding: 'utf8',
            }).split(/\s+/)[0],
          )
        : 0,
  }),
);
