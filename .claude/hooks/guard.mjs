//========== IMPORTS ==========
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

//========== VARIABLES ==========
// File ownership from board/README.md. Only the dev and qa subagents are restricted (hook input carries agent_type).
const INPUT = JSON.parse(readFileSync(0, 'utf8') || '{}');
const ROLE = INPUT.agent_type;
const TOOL = INPUT.tool_name;
const FILE = INPUT.tool_input?.file_path ?? INPUT.tool_input?.notebook_path;
// resolved, so relative paths and '..' segments can't dodge the rules
const TARGET = FILE ? resolve(INPUT.cwd || process.cwd(), String(FILE)) : String(INPUT.tool_input?.command ?? '');
const ACTION = TOOL === 'Read' ? 'read' : TOOL === 'Bash' ? 'run' : 'write';
const TMP = [`${tmpdir()}/`, '/tmp/'];
const RULES = {
  dev: {
    read: () => true,
    run: () => true,
    // test/qa stays writable: the dev updates it where the spec's "Changes earlier behaviour" says, and QA reviews the diff.
    // The gate's own machinery is off limits, so a dev can't pass by editing it.
    write: (p) => !/\/(board\/qa|board\/slices|\.claude\/hooks|\.claude\/agents)\//.test(p)
      && !/\/(board\/STATUS\.md|board\/README\.md|scripts\/gate\.sh|\.claude\/settings[^/]*\.json)$/.test(p),
  },
  qa: {
    read: (p) => !p.includes('/board/reports/'),
    run: (cmd) => !cmd.includes('board/reports'),
    write: (p) => p.includes('/board/qa/') || TMP.some((t) => p.startsWith(t)),
  },
};

//========== MAIN ==========
const RULE = RULES[ROLE];
if (RULE && TARGET && !RULE[ACTION](TARGET)) {
  process.stderr.write(`Blocked: the ${ROLE} agent may not ${ACTION} ${TARGET.slice(0, 200)}. File ownership: board/README.md.\n`);
  process.exit(2);
}
