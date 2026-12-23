import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const DEFAULT_POLICY_PATH = fileURLToPath(new URL('../docs/architecture-policy.json', import.meta.url));
export const BASELINE_SCHEMA_VERSION = 1;

const HARD_BASELINE_KINDS = new Set([
  'cycle',
  'computed-import',
  'process-launch',
  'direct-storage',
  'legacy-edge',
  'unresolved-import',
]);
const WILDCARD_RE = /[*?[\]{}]/;
const posix = path.posix;
const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function normalizeText(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function statementContext(node, sourceFile) {
  let current = node;
  while (current.parent && !ts.isStatement(current)) current = current.parent;
  return normalizeText(current.getText(sourceFile));
}

function stableDigest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function unwrapExpression(expression) {
  let current = expression;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      (typeof ts.isAsExpression === 'function' && ts.isAsExpression(current)) ||
      (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(current)))
  ) {
    current = current.expression;
  }
  return current;
}

function literalString(expression) {
  const node = unwrapExpression(expression);
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function walkAst(root, visitor) {
  visitor(root);
  ts.forEachChild(root, (child) => walkAst(child, visitor));
}

function accessMemberName(expression) {
  const node = unwrapExpression(expression);
  if (!node) return null;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literalString(node.argumentExpression);
  return null;
}

function accessReceiver(expression) {
  const node = unwrapExpression(expression);
  if (!node) return null;
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return node.expression;
  return null;
}

function lineColumn(sourceFile, position) {
  const found = sourceFile.getLineAndCharacterOfPosition(position);
  return { line: found.line + 1, column: found.character + 1 };
}

function arrayOfStrings(value, label, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${label} must be an array`);
    return [];
  }
  for (const item of value) {
    if (!isNonEmptyString(item)) errors.push(`${label} must contain non-empty strings`);
  }
  return value.filter(isNonEmptyString);
}

export function validatePolicy(policy) {
  const errors = [];
  if (!isPlainObject(policy)) return ['policy must be an object'];
  if (policy.schemaVersion !== 1) errors.push('policy.schemaVersion must be 1');
  if (!Number.isInteger(policy.policyVersion) || policy.policyVersion < 1) {
    errors.push('policy.policyVersion must be a positive integer');
  }

  if (!isPlainObject(policy.runtime)) {
    errors.push('policy.runtime must be an object');
  } else {
    const extensions = arrayOfStrings(policy.runtime.extensions, 'policy.runtime.extensions', errors);
    for (const extension of extensions) {
      if (!extension.startsWith('.')) errors.push(`policy.runtime.extensions has invalid extension: ${extension}`);
    }
    arrayOfStrings(policy.runtime.excludeDirectories, 'policy.runtime.excludeDirectories', errors);
    arrayOfStrings(policy.runtime.excludeFilePatterns, 'policy.runtime.excludeFilePatterns', errors);
  }

  const baselineKinds = arrayOfStrings(policy.baselineKinds, 'policy.baselineKinds', errors);
  if (baselineKinds.length === 0) errors.push('policy.baselineKinds must not be empty');
  if (new Set(baselineKinds).size !== baselineKinds.length) errors.push('policy.baselineKinds contains duplicates');
  for (const kind of baselineKinds) {
    if (!HARD_BASELINE_KINDS.has(kind)) {
      errors.push(`policy.baselineKinds contains non-baselineable kind: ${kind}`);
    }
  }
  arrayOfStrings(policy.publicIndexNames, 'policy.publicIndexNames', errors);

  if (!isPlainObject(policy.domains) || Object.keys(policy.domains).length === 0) {
    errors.push('policy.domains must be a non-empty object');
  } else {
    for (const [name, definition] of Object.entries(policy.domains)) {
      if (!/^[a-z][a-z0-9-]*$/.test(name)) errors.push(`policy.domains has invalid name: ${name}`);
      if (!isPlainObject(definition)) {
        errors.push(`policy.domains.${name} must be an object`);
        continue;
      }
      if (definition.owner !== undefined && !isNonEmptyString(definition.owner)) {
        errors.push(`policy.domains.${name}.owner must be a non-empty string`);
      }
      if (!Array.isArray(definition.allowed)) {
        errors.push(`policy.domains.${name}.allowed must be an array`);
        continue;
      }
      for (const target of definition.allowed) {
        if (!isNonEmptyString(target)) {
          errors.push(`policy.domains.${name}.allowed must contain domain names`);
        } else if (!Object.hasOwn(policy.domains, target)) {
          errors.push(`policy.domains.${name}.allowed references unknown domain: ${target}`);
        }
      }
    }
  }

  const domainNames = isPlainObject(policy.domains) ? Object.keys(policy.domains) : [];
  if (!isPlainObject(policy.forbidden)) {
    errors.push('policy.forbidden must be an object');
  } else {
    for (const field of ['appTarget', 'providerTarget']) {
      const target = policy.forbidden[field];
      if (!isNonEmptyString(target) || !domainNames.includes(target)) {
        errors.push(`policy.forbidden.${field} must reference a known domain`);
      }
    }
    for (const field of ['sqliteModules', 'sqlitePathPrefixes', 'httpModules']) {
      arrayOfStrings(policy.forbidden[field], `policy.forbidden.${field}`, errors);
    }
    for (const field of ['httpAllowedDomains', 'environmentAllowedDomains', 'legacyImportAllowedDomains']) {
      for (const domain of arrayOfStrings(policy.forbidden[field], `policy.forbidden.${field}`, errors)) {
        if (!domainNames.includes(domain)) {
          errors.push(`policy.forbidden.${field} references unknown domain: ${domain}`);
        }
      }
    }
  }

  if (!isPlainObject(policy.storage)) {
    errors.push('policy.storage must be an object');
  } else {
    for (const prefix of arrayOfStrings(policy.storage.ownerPrefixes, 'policy.storage.ownerPrefixes', errors)) {
      if (WILDCARD_RE.test(prefix)) errors.push(`policy.storage.ownerPrefixes must not use wildcards: ${prefix}`);
    }
  }

  if (!isPlainObject(policy.process)) {
    errors.push('policy.process must be an object');
  } else {
    arrayOfStrings(policy.process.modules, 'policy.process.modules', errors);
    arrayOfStrings(policy.process.functions, 'policy.process.functions', errors);
  }

  if (!isPlainObject(policy.legacyModules)) {
    errors.push('policy.legacyModules must be an object of exact path to owner');
  } else {
    for (const [file, owner] of Object.entries(policy.legacyModules)) {
      if (!isNonEmptyString(file)) {
        errors.push('policy.legacyModules has an empty path');
        continue;
      }
      if (WILDCARD_RE.test(file)) errors.push(`policy.legacyModules must not allow wildcard paths: ${file}`);
      if (
        file.startsWith('/') ||
        file.includes('\\') ||
        file.split('/').includes('..') ||
        posix.normalize(file) !== file
      ) {
        errors.push(`policy.legacyModules path must be normalized and relative: ${file}`);
      }
      if (!/\.(?:mjs|cjs|js|mts|cts|ts|tsx)$/.test(file)) {
        errors.push(`policy.legacyModules path must be a JS/TS module: ${file}`);
      }
      if (!isNonEmptyString(owner) || WILDCARD_RE.test(owner)) {
        errors.push(`policy.legacyModules owner must be an exact non-empty owner: ${file}`);
      }
    }
  }

  return errors;
}

export function loadPolicy(policyPath = DEFAULT_POLICY_PATH) {
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  const errors = validatePolicy(policy);
  if (errors.length > 0) throw new Error(`Invalid architecture policy: ${errors.join('; ')}`);
  return policy;
}

function collectRuntimeFiles(root, policy) {
  const extensions = new Set(policy.runtime.extensions);
  const excludeDirectories = new Set(policy.runtime.excludeDirectories);
  const excludePatterns = policy.runtime.excludeFilePatterns.map(globToRegExp);
  const files = [];

  function excludedDirectory(name) {
    return name.startsWith('.') || excludeDirectories.has(name);
  }

  function excludedFile(name) {
    return excludePatterns.some((pattern) => pattern.test(name));
  }

  function walk(absoluteDirectory, relativeDirectory) {
    const entries = fs
      .readdirSync(absoluteDirectory, { withFileTypes: true })
      .sort((left, right) => compareStrings(left.name, right.name));
    for (const entry of entries) {
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const absolute = path.join(absoluteDirectory, entry.name);
      if (entry.isDirectory()) {
        if (excludedDirectory(entry.name)) continue;
        walk(absolute, relative);
      } else if (entry.isFile()) {
        if (!extensions.has(posix.extname(entry.name))) continue;
        if (excludedFile(entry.name)) continue;
        files.push(relative);
      }
    }
  }

  walk(root, '');
  return files.sort(compareStrings);
}

function collectImports(sourceFile) {
  const imports = [];
  const computed = [];

  function addImport(specifierNode, kind) {
    const position = specifierNode.getStart(sourceFile);
    const found = lineColumn(sourceFile, position);
    imports.push({
      specifier: specifierNode.text,
      kind,
      line: found.line,
      column: found.column,
    });
  }

  walkAst(sourceFile, (node) => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteralLike(node.moduleSpecifier)) addImport(node.moduleSpecifier, 'static');
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        addImport(node.moduleSpecifier, 'export');
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      const reference = node.moduleReference;
      if (ts.isExternalModuleReference(reference) && reference.expression) {
        if (ts.isStringLiteralLike(reference.expression)) addImport(reference.expression, 'import-equals');
      }
      return;
    }
    if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        addImport(node.argument.literal, 'type-import');
      }
      return;
    }
    if (!ts.isCallExpression(node)) return;
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      const literal = literalString(argument);
      if (literal !== null) {
        const found = lineColumn(sourceFile, node.getStart(sourceFile));
        imports.push({ specifier: literal, kind: 'dynamic', line: found.line, column: found.column });
      } else {
        const found = lineColumn(sourceFile, node.getStart(sourceFile));
        computed.push({
          line: found.line,
          column: found.column,
          site: normalizeText(node.getText(sourceFile)),
          context: statementContext(node, sourceFile),
        });
      }
      return;
    }
    if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length > 0) {
      const argument = node.arguments[0];
      const literal = literalString(argument);
      if (literal !== null) {
        const found = lineColumn(sourceFile, argument.getStart(sourceFile));
        imports.push({ specifier: literal, kind: 'require', line: found.line, column: found.column });
      } else {
        const found = lineColumn(sourceFile, node.getStart(sourceFile));
        computed.push({
          line: found.line,
          column: found.column,
          site: normalizeText(node.getText(sourceFile)),
          context: statementContext(node, sourceFile),
        });
      }
    }
  });

  imports.sort(
    (left, right) =>
      left.line - right.line ||
      left.column - right.column ||
      compareStrings(left.kind, right.kind) ||
      compareStrings(left.specifier, right.specifier),
  );
  computed.sort(
    (left, right) => left.line - right.line || left.column - right.column || compareStrings(left.site, right.site),
  );
  return { imports, computed };
}

function collectProcessBindings(sourceFile, policy) {
  const childModules = new Set(policy.process.modules);
  const launchFunctions = new Set(policy.process.functions);
  const utilModules = new Set(['node:util', 'util']);
  const namespaces = new Set();
  const utilNamespaces = new Set();
  const functionBindings = new Map();
  const promisifiers = new Set();

  function moduleFromExpression(expression) {
    const node = unwrapExpression(expression);
    if (!node) return null;
    if (ts.isAwaitExpression(node)) return moduleFromExpression(node.expression);
    if (!ts.isCallExpression(node)) return null;
    if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length >= 1) {
      return literalString(node.arguments[0]);
    }
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
      return literalString(node.arguments[0]);
    }
    return null;
  }

  function resolvesChildNamespace(expression) {
    const node = unwrapExpression(expression);
    if (!node) return false;
    if (ts.isIdentifier(node) && namespaces.has(node.text)) return true;
    const moduleName = moduleFromExpression(node);
    return moduleName !== null && childModules.has(moduleName);
  }

  function resolvesUtilNamespace(expression) {
    const node = unwrapExpression(expression);
    if (!node) return false;
    if (ts.isIdentifier(node) && utilNamespaces.has(node.text)) return true;
    const moduleName = moduleFromExpression(node);
    return moduleName !== null && utilModules.has(moduleName);
  }

  function resolvesFunctionReference(expression) {
    const node = unwrapExpression(expression);
    if (!node) return null;
    if (ts.isIdentifier(node)) return functionBindings.get(node.text) ?? null;
    const name = accessMemberName(node);
    if (!name || !launchFunctions.has(name)) return null;
    const receiver = accessReceiver(node);
    if (receiver && resolvesChildNamespace(receiver)) return name;
    return null;
  }

  function isPromisifyCallee(expression) {
    const node = unwrapExpression(expression);
    if (!node) return false;
    if (ts.isIdentifier(node)) return promisifiers.has(node.text);
    const name = accessMemberName(node);
    if (name !== 'promisify') return false;
    const receiver = accessReceiver(node);
    return Boolean(receiver && resolvesUtilNamespace(receiver));
  }

  function addNamedBindings(pattern, childModule) {
    let changed = false;
    for (const element of pattern.elements) {
      if (element.dotDotDotToken || !ts.isIdentifier(element.name)) continue;
      const propertyNode = element.propertyName ?? element.name;
      const imported = ts.isIdentifier(propertyNode) || ts.isStringLiteralLike(propertyNode) ? propertyNode.text : null;
      const local = element.name.text;
      if (!imported) continue;
      if (childModule && launchFunctions.has(imported) && functionBindings.get(local) !== imported) {
        functionBindings.set(local, imported);
        changed = true;
      }
      if (!childModule && imported === 'promisify' && !promisifiers.has(local)) {
        promisifiers.add(local);
        changed = true;
      }
    }
    return changed;
  }

  const variableDeclarations = [];
  walkAst(sourceFile, (node) => {
    if (ts.isVariableDeclaration(node)) {
      variableDeclarations.push(node);
      return;
    }
    if (ts.isImportDeclaration(node)) {
      const moduleName = literalString(node.moduleSpecifier);
      const clause = node.importClause;
      if (!moduleName || !clause || clause.isTypeOnly) return;
      if (childModules.has(moduleName)) {
        if (clause.name) namespaces.add(clause.name.text);
        const bindings = clause.namedBindings;
        if (bindings) {
          if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
          else if (ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              if (element.isTypeOnly) continue;
              const propertyNode = element.propertyName ?? element.name;
              const imported =
                ts.isIdentifier(propertyNode) || ts.isStringLiteralLike(propertyNode) ? propertyNode.text : null;
              if (imported && launchFunctions.has(imported)) functionBindings.set(element.name.text, imported);
            }
          }
        }
      } else if (utilModules.has(moduleName)) {
        if (clause.name) utilNamespaces.add(clause.name.text);
        const bindings = clause.namedBindings;
        if (bindings) {
          if (ts.isNamespaceImport(bindings)) utilNamespaces.add(bindings.name.text);
          else if (ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              if (element.isTypeOnly) continue;
              const propertyNode = element.propertyName ?? element.name;
              const imported =
                ts.isIdentifier(propertyNode) || ts.isStringLiteralLike(propertyNode) ? propertyNode.text : null;
              if (imported === 'promisify') promisifiers.add(element.name.text);
            }
          }
        }
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      const reference = node.moduleReference;
      if (!ts.isExternalModuleReference(reference) || !reference.expression) return;
      const moduleName = literalString(reference.expression);
      if (moduleName && childModules.has(moduleName)) namespaces.add(node.name.text);
      else if (moduleName && utilModules.has(moduleName)) utilNamespaces.add(node.name.text);
    }
  });

  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const declaration of variableDeclarations) {
      const initializer = declaration.initializer ? unwrapExpression(declaration.initializer) : null;
      if (!initializer) continue;
      const moduleName = moduleFromExpression(initializer);
      if (ts.isIdentifier(declaration.name)) {
        const local = declaration.name.text;
        if (ts.isIdentifier(initializer)) {
          const target = functionBindings.get(initializer.text);
          if (target && functionBindings.get(local) !== target) {
            functionBindings.set(local, target);
            changed = true;
          }
        }
        if (moduleName && childModules.has(moduleName) && !namespaces.has(local)) {
          namespaces.add(local);
          changed = true;
        }
        if (moduleName && utilModules.has(moduleName) && !utilNamespaces.has(local)) {
          utilNamespaces.add(local);
          changed = true;
        }
        const memberName = accessMemberName(initializer);
        if (memberName) {
          const receiver = accessReceiver(initializer);
          if (
            receiver &&
            launchFunctions.has(memberName) &&
            resolvesChildNamespace(receiver) &&
            functionBindings.get(local) !== memberName
          ) {
            functionBindings.set(local, memberName);
            changed = true;
          }
          if (receiver && memberName === 'promisify' && resolvesUtilNamespace(receiver) && !promisifiers.has(local)) {
            promisifiers.add(local);
            changed = true;
          }
        }
        if (
          ts.isCallExpression(initializer) &&
          isPromisifyCallee(initializer.expression) &&
          initializer.arguments.length >= 1
        ) {
          const target = resolvesFunctionReference(initializer.arguments[0]);
          if (target && functionBindings.get(local) !== target) {
            functionBindings.set(local, target);
            changed = true;
          }
        }
      } else if (ts.isObjectBindingPattern(declaration.name)) {
        if (moduleName && childModules.has(moduleName)) {
          if (addNamedBindings(declaration.name, true)) changed = true;
        } else if (moduleName && utilModules.has(moduleName)) {
          if (addNamedBindings(declaration.name, false)) changed = true;
        } else if (resolvesChildNamespace(initializer)) {
          if (addNamedBindings(declaration.name, true)) changed = true;
        } else if (resolvesUtilNamespace(initializer)) {
          if (addNamedBindings(declaration.name, false)) changed = true;
        }
      }
    }
    if (!changed) break;
  }

  function resolveCallee(expression) {
    const node = unwrapExpression(expression);
    if (!node) return null;
    if (ts.isIdentifier(node)) return functionBindings.get(node.text) ?? null;
    const name = accessMemberName(node);
    if (!name || !launchFunctions.has(name)) return null;
    const receiver = accessReceiver(node);
    if (receiver && resolvesChildNamespace(receiver)) return name;
    return null;
  }

  return { resolveCallee };
}

function findProcessLaunchSites(sourceFile, policy) {
  const bindings = collectProcessBindings(sourceFile, policy);
  const sites = [];
  walkAst(sourceFile, (node) => {
    if (!ts.isCallExpression(node)) return;
    const functionName = bindings.resolveCallee(node.expression);
    if (!functionName) return;
    const argument = node.arguments[0];
    let entry = '<missing>';
    if (argument) {
      const literal = literalString(argument);
      entry = literal !== null ? literal : normalizeText(argument.getText(sourceFile));
    }
    const found = lineColumn(sourceFile, node.getStart(sourceFile));
    sites.push({
      line: found.line,
      column: found.column,
      functionName,
      entry,
      site: `${functionName}:${entry}`,
      context: statementContext(node, sourceFile),
    });
  });
  sites.sort(
    (left, right) =>
      left.line - right.line ||
      left.column - right.column ||
      compareStrings(left.functionName, right.functionName) ||
      compareStrings(left.entry, right.entry),
  );
  return sites;
}

function isStoreReceiver(expression) {
  const node = unwrapExpression(expression);
  if (!node) return false;
  if (ts.isIdentifier(node)) return node.text === 'store';
  return accessMemberName(node) === 'store';
}

function findDirectStorageSites(sourceFile) {
  const sites = [];
  walkAst(sourceFile, (node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'db') {
      if (!isStoreReceiver(node.expression)) return;
      const found = lineColumn(sourceFile, node.getStart(sourceFile));
      sites.push({
        line: found.line,
        column: found.column,
        site: `${normalizeText(node.expression.getText(sourceFile))}.db`,
        context: statementContext(node, sourceFile),
      });
      return;
    }
    if (ts.isElementAccessExpression(node) && accessMemberName(node) === 'db') {
      if (!isStoreReceiver(node.expression)) return;
      const found = lineColumn(sourceFile, node.getStart(sourceFile));
      sites.push({
        line: found.line,
        column: found.column,
        site: `${normalizeText(node.expression.getText(sourceFile))}['db']`,
        context: statementContext(node, sourceFile),
      });
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isStoreReceiver(node.initializer)
    ) {
      for (const element of node.name.elements) {
        const propertyNode = element.propertyName ?? element.name;
        const property =
          ts.isIdentifier(propertyNode) || ts.isStringLiteralLike(propertyNode) ? propertyNode.text : null;
        if (property !== 'db') continue;
        const found = lineColumn(sourceFile, element.getStart(sourceFile));
        sites.push({
          line: found.line,
          column: found.column,
          site: `{db}<-${normalizeText(node.initializer.getText(sourceFile))}`,
          context: statementContext(node, sourceFile),
        });
      }
    }
  });
  sites.sort(
    (left, right) => left.line - right.line || left.column - right.column || compareStrings(left.site, right.site),
  );
  return sites;
}

function findEnvironmentSites(sourceFile, rel, policy) {
  const info = domainInfo(rel, policy);
  if (!info.isSrc || !info.known) return [];
  if (policy.forbidden.environmentAllowedDomains.includes(info.domain)) return [];
  const sites = [];
  walkAst(sourceFile, (node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'env') {
      const receiver = unwrapExpression(node.expression);
      if (
        (ts.isIdentifier(receiver) && receiver.text === 'process') ||
        (ts.isMetaProperty(receiver) && receiver.getText(sourceFile) === 'import.meta')
      ) {
        const found = lineColumn(sourceFile, node.getStart(sourceFile));
        sites.push({ line: found.line, column: found.column, site: normalizeText(node.getText(sourceFile)) });
      }
      return;
    }
    if (ts.isElementAccessExpression(node) && accessMemberName(node) === 'env') {
      const receiver = unwrapExpression(node.expression);
      if (
        (ts.isIdentifier(receiver) && receiver.text === 'process') ||
        (ts.isMetaProperty(receiver) && receiver.getText(sourceFile) === 'import.meta')
      ) {
        const found = lineColumn(sourceFile, node.getStart(sourceFile));
        sites.push({ line: found.line, column: found.column, site: normalizeText(node.getText(sourceFile)) });
      }
    }
  });
  sites.sort(
    (left, right) => left.line - right.line || left.column - right.column || compareStrings(left.site, right.site),
  );
  return sites;
}

function domainInfo(rel, policy) {
  if (!rel.startsWith('src/')) return { isSrc: false, domain: null, known: false };
  const parts = rel.split('/');
  if (parts.length < 3) return { isSrc: true, domain: null, known: false };
  const domain = parts[1];
  return { isSrc: true, domain, known: Object.hasOwn(policy.domains, domain) };
}

function ownerForFile(rel, policy) {
  const info = domainInfo(rel, policy);
  if (info.isSrc) {
    if (!info.known || !info.domain) return 'src-unowned';
    return policy.domains[info.domain].owner || info.domain;
  }
  if (Object.hasOwn(policy.legacyModules, rel)) return policy.legacyModules[rel];
  return 'unregistered-legacy';
}

function matchesOwnerPrefix(rel, prefix) {
  if (prefix.endsWith('/')) return rel.startsWith(prefix);
  return rel === prefix || rel.startsWith(`${prefix}/`);
}

function isStorageOwner(rel, policy) {
  return policy.storage.ownerPrefixes.some((prefix) => matchesOwnerPrefix(rel, prefix));
}

function isPublicIndex(target, targetDomain, policy) {
  return posix.dirname(target) === `src/${targetDomain}` && policy.publicIndexNames.includes(posix.basename(target));
}

function matchesModule(specifier, modules) {
  return modules.some((moduleName) => specifier === moduleName || specifier.startsWith(`${moduleName}/`));
}

function resolveImport(root, fileSet, importer, specifier) {
  const relative = specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..';
  if (!relative) return { type: 'external', specifier };
  const candidate = posix.normalize(posix.join(posix.dirname(importer), specifier));
  if (candidate === '..' || candidate.startsWith('../') || candidate.startsWith('/')) {
    return { type: 'outside', candidate };
  }
  const candidates = [];
  const addCandidate = (item) => {
    if (item && !candidates.includes(item)) candidates.push(item);
  };
  addCandidate(candidate);
  const extension = posix.extname(candidate);
  if (extension === '.js') {
    const base = candidate.slice(0, -3);
    for (const next of ['.ts', '.tsx', '.mts', '.cts']) addCandidate(base + next);
  } else if (extension === '.mjs') {
    addCandidate(`${candidate.slice(0, -4)}.mts`);
  } else if (extension === '.cjs') {
    addCandidate(`${candidate.slice(0, -4)}.cts`);
  } else if (extension === '') {
    for (const next of ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']) addCandidate(candidate + next);
    for (const next of ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']) {
      addCandidate(`${candidate}/index${next}`);
    }
  }
  for (const item of candidates) {
    if (fileSet.has(item)) return { type: 'local', target: item, candidate };
  }
  for (const item of candidates) {
    try {
      const absolute = path.join(root, ...item.split('/'));
      if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) return { type: 'excluded', candidate: item };
    } catch {
      // An unreadable excluded candidate stays unresolved below.
    }
  }
  return { type: 'unresolved', candidate };
}

function findCycles(files, adjacency) {
  let index = 0;
  const indices = new Map();
  const lowLinks = new Map();
  const stack = [];
  const onStack = new Set();
  const cycles = [];

  function strongConnect(vertex) {
    indices.set(vertex, index);
    lowLinks.set(vertex, index);
    index++;
    stack.push(vertex);
    onStack.add(vertex);
    for (const neighbor of adjacency.get(vertex) ?? []) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowLinks.set(vertex, Math.min(lowLinks.get(vertex), lowLinks.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowLinks.set(vertex, Math.min(lowLinks.get(vertex), indices.get(neighbor)));
      }
    }
    if (lowLinks.get(vertex) !== indices.get(vertex)) return;
    const members = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      members.push(member);
    } while (member !== vertex);
    members.sort(compareStrings);
    const selfLoop = members.length === 1 && (adjacency.get(vertex) ?? []).includes(vertex);
    if (members.length > 1 || selfLoop) cycles.push({ files: members, selfLoop });
  }

  for (const file of [...files].sort(compareStrings)) {
    if (!indices.has(file)) strongConnect(file);
  }
  cycles.sort((left, right) => compareStrings(left.files.join(','), right.files.join(',')));
  return cycles;
}

export function analyzeRepository({ root, policy = loadPolicy() }) {
  const policyErrors = validatePolicy(policy);
  if (policyErrors.length > 0) throw new Error(`Invalid architecture policy: ${policyErrors.join('; ')}`);
  const absoluteRoot = path.resolve(root);
  const files = collectRuntimeFiles(absoluteRoot, policy);
  const fileSet = new Set(files);
  const sourceFiles = new Map();
  for (const rel of files) {
    const text = fs.readFileSync(path.join(absoluteRoot, ...rel.split('/')), 'utf8');
    sourceFiles.set(rel, ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true));
  }

  const violations = [];
  const identityCounts = new Map();
  const rawGraph = new Map(files.map((file) => [file, []]));
  const edgeOccurrences = new Map();

  function addViolation(specification) {
    const owner = specification.owner ?? ownerForFile(specification.file, policy);
    const key = stableDigest([
      specification.kind,
      specification.file,
      specification.site,
      specification.context ?? null,
      specification.edges ?? null,
    ]);
    const occurrence = (identityCounts.get(key) ?? 0) + 1;
    identityCounts.set(key, occurrence);
    // Source coordinates are diagnostics; unrelated line insertions must not create new exceptions.
    const id = `${specification.kind}:${key}:${occurrence}`;
    const violation = {
      id,
      kind: specification.kind,
      file: specification.file,
      line: specification.line,
      column: specification.column,
      site: specification.site,
      owner,
      baselineable: HARD_BASELINE_KINDS.has(specification.kind) && policy.baselineKinds.includes(specification.kind),
    };
    if (specification.members) violation.members = [...specification.members];
    if (specification.edges) violation.edges = [...specification.edges];
    if (specification.selfCycle !== undefined) violation.selfCycle = specification.selfCycle;
    violations.push(violation);
  }

  function addEdge(from, to, occurrence) {
    rawGraph.get(from).push(to);
    const key = `${from}\u0000${to}`;
    let edge = edgeOccurrences.get(key);
    if (!edge) {
      edge = { from, to, occurrences: [] };
      edgeOccurrences.set(key, edge);
    }
    edge.occurrences.push(occurrence);
  }

  function evaluateDomainImport(rel, sourceInfo, imp, resolved) {
    const sourceDomain = sourceInfo.domain;
    const add = (kind, site) => addViolation({ kind, file: rel, line: imp.line, column: imp.column, site });
    if (resolved.type === 'external') {
      if (matchesModule(imp.specifier, policy.forbidden.sqliteModules) && sourceDomain !== 'storage') {
        add('forbidden-concrete-sqlite', imp.specifier);
      }
      if (
        matchesModule(imp.specifier, policy.forbidden.httpModules) &&
        !policy.forbidden.httpAllowedDomains.includes(sourceDomain)
      ) {
        add('forbidden-http-import', imp.specifier);
      }
      return;
    }
    let targetPath = null;
    if (resolved.type === 'local') targetPath = resolved.target;
    else if (resolved.type === 'unresolved' && resolved.candidate?.startsWith('src/')) {
      targetPath = resolved.candidate;
    }
    if (!targetPath || !targetPath.startsWith('src/')) {
      if (resolved.type === 'local' && !policy.forbidden.legacyImportAllowedDomains.includes(sourceDomain)) {
        add('forbidden-legacy-import', `${imp.specifier}->${resolved.target}`);
      }
      return;
    }
    const targetInfo = domainInfo(targetPath, policy);
    if (!targetInfo.known || !targetInfo.domain) return;
    const targetDomain = targetInfo.domain;
    if (
      policy.forbidden.sqlitePathPrefixes.some((prefix) => targetPath.startsWith(prefix)) &&
      sourceDomain !== 'storage'
    ) {
      add('forbidden-concrete-sqlite', `${imp.specifier}->${targetPath}`);
    }
    if (targetDomain === policy.forbidden.appTarget && sourceDomain !== policy.forbidden.appTarget) {
      add('forbidden-import-app', `${imp.specifier}->${targetPath}`);
    }
    if (
      targetDomain === policy.forbidden.providerTarget &&
      sourceDomain !== policy.forbidden.providerTarget &&
      sourceDomain !== policy.forbidden.appTarget
    ) {
      add('forbidden-import-provider', `${imp.specifier}->${targetPath}`);
    }
    if (targetDomain !== sourceDomain) {
      const allowed = new Set(policy.domains[sourceDomain].allowed);
      if (!allowed.has(targetDomain)) add('forbidden-domain-direction', `${sourceDomain}->${targetDomain}`);
      if (!isPublicIndex(targetPath, targetDomain, policy)) {
        add('deep-import', `${imp.specifier}->${targetPath}`);
      }
    }
  }

  for (const rel of files) {
    const sourceFile = sourceFiles.get(rel);
    const info = domainInfo(rel, policy);
    if (!info.isSrc) {
      if (!Object.hasOwn(policy.legacyModules, rel)) {
        addViolation({ kind: 'unregistered-legacy-module', file: rel, line: 1, column: 1, site: rel });
      }
    } else if (!info.known) {
      addViolation({ kind: 'unknown-domain', file: rel, line: 1, column: 1, site: rel });
    }

    const { imports, computed } = collectImports(sourceFile);
    for (const item of computed) {
      addViolation({
        kind: 'computed-import',
        file: rel,
        line: item.line,
        column: item.column,
        site: item.site,
        context: item.context,
      });
    }
    for (const site of findProcessLaunchSites(sourceFile, policy)) {
      addViolation({
        kind: 'process-launch',
        file: rel,
        line: site.line,
        column: site.column,
        site: site.site,
        context: site.context,
      });
    }
    if (!isStorageOwner(rel, policy)) {
      for (const site of findDirectStorageSites(sourceFile)) {
        addViolation({
          kind: 'direct-storage',
          file: rel,
          line: site.line,
          column: site.column,
          site: site.site,
          context: site.context,
        });
      }
    }
    for (const site of findEnvironmentSites(sourceFile, rel, policy)) {
      addViolation({
        kind: 'forbidden-environment',
        file: rel,
        line: site.line,
        column: site.column,
        site: site.site,
      });
    }

    for (const imp of imports) {
      const resolved = resolveImport(absoluteRoot, fileSet, rel, imp.specifier);
      if (resolved.type === 'local') addEdge(rel, resolved.target, imp);
      else if (resolved.type === 'outside') {
        addViolation({
          kind: 'outside-repository-import',
          file: rel,
          line: imp.line,
          column: imp.column,
          site: imp.specifier,
        });
      } else if (resolved.type === 'unresolved') {
        addViolation({
          kind: 'unresolved-import',
          file: rel,
          line: imp.line,
          column: imp.column,
          site: imp.specifier,
        });
      }
      if (info.isSrc && info.known) evaluateDomainImport(rel, info, imp, resolved);
      // A legacy composition point may enter a migrated domain through its public API.
      // It may not create a new backdoor to an internal module.
      if (
        !info.isSrc &&
        Object.hasOwn(policy.legacyModules, rel) &&
        resolved.type === 'local' &&
        resolved.target.startsWith('src/')
      ) {
        const owner = policy.legacyModules[rel];
        if (Object.hasOwn(policy.domains, owner)) evaluateDomainImport(rel, { domain: owner }, imp, resolved);
        else {
          const target = domainInfo(resolved.target, policy);
          if (!target.known || !isPublicIndex(resolved.target, target.domain, policy)) {
            addViolation({
              kind: 'deep-import',
              file: rel,
              line: imp.line,
              column: imp.column,
              site: `${imp.specifier}->${resolved.target}`,
            });
          }
        }
      }
    }
  }

  const edges = [...edgeOccurrences.values()]
    .map((edge) => ({
      from: edge.from,
      to: edge.to,
      specifiers: [...new Set(edge.occurrences.map((occurrence) => occurrence.specifier))].sort(compareStrings),
    }))
    .sort((left, right) => compareStrings(left.from, right.from) || compareStrings(left.to, right.to));

  for (const edge of edgeOccurrences.values()) {
    if (!Object.hasOwn(policy.legacyModules, edge.from) || edge.to.startsWith('src/')) continue;
    edge.occurrences.sort(
      (left, right) => left.line - right.line || left.column - right.column || compareStrings(left.kind, right.kind),
    );
    const first = edge.occurrences[0];
    addViolation({
      kind: 'legacy-edge',
      file: edge.from,
      line: first.line,
      column: first.column,
      site: `${edge.from}->${edge.to}`,
      owner: policy.legacyModules[edge.from],
    });
  }

  const adjacency = new Map();
  const graph = {};
  for (const file of files) {
    const targets = [...new Set(rawGraph.get(file) ?? [])].sort(compareStrings);
    adjacency.set(file, targets);
    graph[file] = targets;
  }
  for (const cycle of findCycles(files, adjacency)) {
    const memberSet = new Set(cycle.files);
    const cycleEdges = [];
    for (const [from, targets] of adjacency) {
      if (!memberSet.has(from)) continue;
      for (const to of targets) {
        if (memberSet.has(to)) cycleEdges.push(`${from}->${to}`);
      }
    }
    cycleEdges.sort(compareStrings);
    const owners = [...new Set(cycle.files.map((file) => ownerForFile(file, policy)))].sort(compareStrings);
    addViolation({
      kind: 'cycle',
      file: cycle.files[0],
      line: 1,
      column: 1,
      site: cycle.files.join(','),
      owner: owners.join(','),
      members: cycle.files,
      edges: cycleEdges,
      selfCycle: cycle.selfLoop,
    });
  }

  violations.sort(
    (left, right) =>
      compareStrings(left.file, right.file) ||
      left.line - right.line ||
      left.column - right.column ||
      compareStrings(left.kind, right.kind) ||
      compareStrings(left.site, right.site) ||
      compareStrings(left.id, right.id),
  );

  const byKind = {};
  for (const violation of violations) byKind[violation.kind] = (byKind[violation.kind] ?? 0) + 1;
  const sortedByKind = Object.fromEntries(
    Object.keys(byKind)
      .sort(compareStrings)
      .map((kind) => [kind, byKind[kind]]),
  );

  return {
    schemaVersion: 1,
    policyVersion: policy.policyVersion,
    files,
    edges,
    graph,
    violations,
    summary: {
      files: files.length,
      edges: edges.length,
      violations: violations.length,
      byKind: sortedByKind,
    },
  };
}

function compareBaselineEntries(left, right) {
  return (
    compareStrings(left.file, right.file) ||
    left.line - right.line ||
    left.column - right.column ||
    compareStrings(left.kind, right.kind) ||
    compareStrings(left.site, right.site) ||
    compareStrings(left.id, right.id)
  );
}

export function createBaseline(report, policy) {
  const entries = report.violations
    .filter((violation) => violation.baselineable && policy.baselineKinds.includes(violation.kind))
    .map((violation) => ({
      id: violation.id,
      kind: violation.kind,
      file: violation.file,
      line: violation.line,
      column: violation.column,
      site: violation.site,
      owner: violation.owner,
    }))
    .sort(compareBaselineEntries);
  return {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    policyVersion: policy.policyVersion,
    entries,
  };
}

export function validateBaseline(baseline, policy) {
  const errors = [];
  if (!isPlainObject(baseline)) return ['baseline must be an object'];
  if (baseline.schemaVersion !== BASELINE_SCHEMA_VERSION) {
    errors.push(`baseline.schemaVersion must be ${BASELINE_SCHEMA_VERSION}`);
  }
  if (baseline.policyVersion !== policy.policyVersion) {
    errors.push(`baseline.policyVersion ${baseline.policyVersion} does not match policy ${policy.policyVersion}`);
  }
  if (!Array.isArray(baseline.entries)) {
    errors.push('baseline.entries must be an array');
    return errors;
  }
  const allowedKinds = new Set(policy.baselineKinds);
  const seenIds = new Set();
  baseline.entries.forEach((entry, index) => {
    const prefix = `baseline.entries[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    for (const field of ['id', 'kind', 'file', 'site', 'owner']) {
      if (!isNonEmptyString(entry[field])) errors.push(`${prefix}.${field} must be a non-empty string`);
    }
    if (!Number.isInteger(entry.line) || entry.line < 1) errors.push(`${prefix}.line must be a positive integer`);
    if (!Number.isInteger(entry.column) || entry.column < 1) {
      errors.push(`${prefix}.column must be a positive integer`);
    }
    if (isNonEmptyString(entry.id) && WILDCARD_RE.test(entry.id)) {
      errors.push(`${prefix}.id must not use wildcards`);
    }
    if (isNonEmptyString(entry.file)) {
      if (
        WILDCARD_RE.test(entry.file) ||
        entry.file.startsWith('/') ||
        entry.file.includes('\\') ||
        entry.file.split('/').includes('..') ||
        posix.normalize(entry.file) !== entry.file
      ) {
        errors.push(`${prefix}.file must be an exact normalized relative path`);
      }
    }
    if (isNonEmptyString(entry.owner) && WILDCARD_RE.test(entry.owner)) {
      errors.push(`${prefix}.owner must not use wildcards`);
    }
    if (isNonEmptyString(entry.kind) && !allowedKinds.has(entry.kind)) {
      errors.push(`${prefix}.kind is not baselineable: ${entry.kind}`);
    }
    if (isNonEmptyString(entry.id)) {
      if (seenIds.has(entry.id)) errors.push(`${prefix}.id is duplicated: ${entry.id}`);
      seenIds.add(entry.id);
    }
  });
  return errors;
}

export function evaluateBaseline(report, baseline, policy) {
  const errors = validateBaseline(baseline, policy);
  const hardViolations = report.violations.filter((violation) => !violation.baselineable);
  const baselineable = report.violations.filter((violation) => violation.baselineable);
  if (errors.length > 0) {
    return { ok: false, errors, newViolations: baselineable, hardViolations, baselined: [], stale: [] };
  }
  const byId = new Map(baseline.entries.map((entry) => [entry.id, entry]));
  const newViolations = [];
  const baselined = [];
  const matchedIds = new Set();
  for (const violation of baselineable) {
    const entry = byId.get(violation.id);
    if (
      entry &&
      entry.kind === violation.kind &&
      entry.file === violation.file &&
      entry.owner === violation.owner &&
      entry.site === violation.site
    ) {
      baselined.push(violation);
      matchedIds.add(entry.id);
    } else {
      newViolations.push(violation);
    }
  }
  const stale = baseline.entries
    .filter((entry) => !matchedIds.has(entry.id))
    .slice()
    .sort(compareBaselineEntries);
  return {
    ok: newViolations.length === 0 && hardViolations.length === 0 && errors.length === 0,
    errors,
    newViolations,
    hardViolations,
    baselined,
    stale,
  };
}
