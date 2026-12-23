import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_POLICY_PATH,
  analyzeRepository,
  createBaseline,
  evaluateBaseline,
  loadPolicy,
  validateBaseline,
} from './architecture-analyzer.mjs';

const USAGE = `Usage: node test/architecture-check.mjs [root] [options]

Options:
  --policy <file>             Policy JSON (default: docs/architecture-policy.json)
  --baseline <file>           Baseline JSON (default: <root>/docs/architecture-baseline.json)
  --generate-baseline [file]  Write a deterministic baseline from the current AST
  --ratchet-against <file>    Reject new entries in an existing baseline
  --no-baseline               Report all baselineable observations as new
  --json                      Print deterministic machine-readable JSON
  --help                      Show this help
`;

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function displayPath(filePath, root) {
  const relative = path.relative(root, filePath);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(path.sep).join('/');
  const fromCwd = path.relative(process.cwd(), filePath);
  if (fromCwd && !fromCwd.startsWith('..') && !path.isAbsolute(fromCwd)) return fromCwd.split(path.sep).join('/');
  return path.basename(filePath);
}

function sortViolations(violations) {
  return violations
    .slice()
    .sort(
      (left, right) =>
        compareStrings(left.file, right.file) ||
        left.line - right.line ||
        left.column - right.column ||
        compareStrings(left.kind, right.kind) ||
        compareStrings(left.site, right.site) ||
        compareStrings(left.id, right.id),
    );
}

function parseArguments(argv) {
  const options = {
    root: null,
    policyPath: null,
    baselinePath: null,
    generateBaseline: null,
    noBaseline: false,
    ratchetAgainst: null,
    json: false,
    help: false,
  };
  function takeValue(index, flag) {
    if (index + 1 >= argv.length) throw new Error(`${flag} requires a value`);
    return argv[index + 1];
  }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') options.help = true;
    else if (argument === '--json') options.json = true;
    else if (argument === '--no-baseline') options.noBaseline = true;
    else if (argument === '--ratchet-against') {
      options.ratchetAgainst = takeValue(index, '--ratchet-against');
      index++;
    } else if (argument === '--policy') {
      options.policyPath = takeValue(index, '--policy');
      index++;
    } else if (argument.startsWith('--policy=')) options.policyPath = argument.slice('--policy='.length);
    else if (argument === '--baseline') {
      options.baselinePath = takeValue(index, '--baseline');
      index++;
    } else if (argument.startsWith('--baseline=')) options.baselinePath = argument.slice('--baseline='.length);
    else if (argument === '--generate-baseline') {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('-')) {
        options.generateBaseline = next;
        index++;
      } else {
        options.generateBaseline = '';
      }
    } else if (argument.startsWith('--generate-baseline=')) {
      options.generateBaseline = argument.slice('--generate-baseline='.length);
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      if (options.root !== null) throw new Error(`Unexpected positional argument: ${argument}`);
      options.root = argument;
    }
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const root = path.resolve(options.root ?? process.cwd());
  const policyFile = options.policyPath ? path.resolve(process.cwd(), options.policyPath) : DEFAULT_POLICY_PATH;
  let policy;
  try {
    policy = loadPolicy(policyFile);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  let report;
  try {
    report = analyzeRepository({ root, policy });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const baselineFile = options.baselinePath
    ? path.resolve(process.cwd(), options.baselinePath)
    : path.join(root, 'docs/architecture-baseline.json');

  if (options.generateBaseline !== null) {
    const target =
      options.generateBaseline === '' ? baselineFile : path.resolve(process.cwd(), options.generateBaseline);
    const hardViolations = report.violations.filter((violation) => !violation.baselineable);
    if (hardViolations.length > 0) {
      const sorted = sortViolations(hardViolations);
      if (options.json) {
        console.log(JSON.stringify({ ok: false, generated: false, hardViolations: sorted }, null, 2));
      } else {
        console.error('Refusing to generate a baseline while non-baselineable violations exist:');
        for (const violation of sorted) {
          console.error(`${violation.file}:${violation.line}:${violation.column}: ${violation.kind} ${violation.site}`);
        }
      }
      return 1;
    }
    const baseline = createBaseline(report, policy);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(baseline, null, 2)}\n`);
    const summary = {
      ok: true,
      generated: true,
      path: displayPath(target, root),
      schemaVersion: baseline.schemaVersion,
      policyVersion: baseline.policyVersion,
      entries: baseline.entries.length,
    };
    if (options.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(
        `Architecture baseline generated: ${summary.path} (${summary.entries} entries, schema ${summary.schemaVersion}, policy ${summary.policyVersion})`,
      );
    }
    return 0;
  }

  let baseline = null;
  let baselineErrors = [];
  if (!options.noBaseline) {
    try {
      const text = fs.readFileSync(baselineFile, 'utf8');
      try {
        baseline = JSON.parse(text);
      } catch (error) {
        baselineErrors = [`baseline JSON invalid: ${error.message}`];
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        baselineErrors = [
          `baseline file missing: ${displayPath(baselineFile, root)} (generate with --generate-baseline)`,
        ];
      } else {
        baselineErrors = [`baseline unreadable: ${error.message}`];
      }
    }
  }

  // A regenerated candidate baseline cannot silently permit new violations.
  if (options.ratchetAgainst) {
    try {
      if (!baseline) throw new Error('ratchet requires a candidate baseline');
      const previous = JSON.parse(fs.readFileSync(path.resolve(options.ratchetAgainst), 'utf8'));
      const priorErrors = validateBaseline(previous, policy);
      if (priorErrors.length) throw new Error(priorErrors.join('; '));
      const prior = new Map(previous.entries.map((entry) => [entry.id, entry]));
      for (const entry of baseline.entries) {
        const old = prior.get(entry.id);
        if (!old || ['kind', 'file', 'site', 'owner'].some((field) => old[field] !== entry[field])) {
          baselineErrors.push(`new or altered baseline exception: ${entry.kind} ${entry.file} ${entry.site}`);
        }
      }
    } catch (error) {
      baselineErrors.push(`invalid baseline ratchet: ${error.message}`);
    }
  }

  let evaluation;
  if (baselineErrors.length > 0) {
    evaluation = {
      ok: false,
      errors: baselineErrors,
      newViolations: report.violations.filter((violation) => violation.baselineable),
      hardViolations: report.violations.filter((violation) => !violation.baselineable),
      baselined: [],
      stale: [],
    };
  } else if (options.noBaseline) {
    evaluation = evaluateBaseline(
      report,
      { schemaVersion: 1, policyVersion: policy.policyVersion, entries: [] },
      policy,
    );
  } else {
    evaluation = evaluateBaseline(report, baseline, policy);
  }

  if (options.ratchetAgainst && evaluation.stale.length > 0) {
    evaluation.ok = false;
    evaluation.errors.push('Remove stale baseline entries in this PR; retired exceptions must not be reintroduced.');
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: evaluation.ok,
          policyVersion: report.policyVersion,
          summary: report.summary,
          files: report.files,
          edges: report.edges,
          graph: report.graph,
          violations: report.violations,
          newViolations: evaluation.newViolations,
          hardViolations: evaluation.hardViolations,
          baselinedCount: evaluation.baselined.length,
          staleBaselineEntries: evaluation.stale,
          errors: evaluation.errors,
        },
        null,
        2,
      ),
    );
  } else if (evaluation.ok) {
    console.log(
      `Architecture boundaries OK: files ${report.summary.files}, edges ${report.summary.edges}, baselined ${evaluation.baselined.length}, stale baseline entries ${evaluation.stale.length}.`,
    );
    if (evaluation.stale.length > 0) {
      console.log(`Stale baseline entries can be removed: ${evaluation.stale.length}.`);
    }
  } else {
    for (const error of evaluation.errors) console.error(`architecture error: ${error}`);
    const reported = sortViolations([...evaluation.hardViolations, ...evaluation.newViolations]);
    for (const violation of reported) {
      console.error(
        `${violation.file}:${violation.line}:${violation.column}: ${violation.kind} [${violation.owner}] ${violation.site}`,
      );
    }
    console.error(
      `Architecture boundary check FAILED: ${evaluation.hardViolations.length} hard, ${evaluation.newViolations.length} new, ${evaluation.errors.length} baseline errors, ${evaluation.stale.length} stale baseline entries.`,
    );
  }
  return evaluation.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}

export { main };
