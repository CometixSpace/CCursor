import * as acorn from 'acorn';

export const EDIT_MODEL_MODE_HELPER = '__byokUseSessionModel';
const HANDLE_PROP = '__byokComposerDataHandle';
const PATCH_MARKERS = ['__byokEditModelProps', '__byokEditModelHandle', '__byokEditModelSubmit'];
const COMPONENT_PATTERN = /\bfunction\s+[A-Za-z_$][\w$]*\s*\(\s*\{(?=[^}]*\binitialText\b)(?=[^}]*\bmodelConfigService\b)(?=[^}]*\bcomposerId\b)(?=[^}]*\bagentReference\b)/g;

export function hasMessageEditModel(source) {
  return source.search(COMPONENT_PATTERN) !== -1;
}

export function isMessageEditModelPatched(source) {
  return PATCH_MARKERS.every(marker => source.includes(`/*${marker}*/`));
}

function visitNodes(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (node.type) visit(node);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach(entry => visitNodes(entry, visit));
    else if (child && typeof child === 'object') visitNodes(child, visit);
  }
}

function parseExpression(source, offset) {
  const expression = acorn.parseExpressionAt(source, offset, { ecmaVersion: 'latest', sourceType: 'module' });
  return expression.type === 'SequenceExpression' ? expression.expressions[0] : expression;
}

function requireSingle(matches, label, target) {
  if (matches.length !== 1) {
    throw new Error(`${label}: expected one ${target}, found ${matches.length} (message edit model shape changed)`);
  }
  return matches[0];
}

function isMember(node, propertyName) {
  return node?.type === 'MemberExpression' && !node.computed && node.property.name === propertyName;
}

/** Keep the legacy edit picker and resubmission on the same per-conversation model. */
export function patchMessageEditModel(source, label) {
  if (!hasMessageEditModel(source) || isMessageEditModelPatched(source)) {
    return { source, changed: false };
  }
  if (PATCH_MARKERS.some(marker => source.includes(`/*${marker}*/`))) {
    throw new Error(`${label}: partial message edit model patch detected`);
  }

  const edits = [];
  const componentCandidates = [];
  for (const match of source.matchAll(COMPONENT_PATTERN)) {
    const component = parseExpression(source, match.index);
    const props = component.params?.[0];
    if (component.type !== 'FunctionExpression' || props?.type !== 'ObjectPattern') continue;
    const referenceProp = props.properties.find(property => property.key?.name === 'agentReference');
    if (referenceProp?.value.type !== 'Identifier') continue;
    const bindings = [];
    visitNodes(component.body, node => {
      const expression = node.type === 'VariableDeclarator' && node.init?.type === 'ChainExpression'
        ? node.init.expression : undefined;
      if (isMember(expression, 'composerDataHandle') && expression.optional
        && expression.object.type === 'Identifier' && expression.object.name === referenceProp.value.name) {
        bindings.push(node.init);
      }
    });
    if (bindings.length > 0) {
      componentCandidates.push({ node: component, props, binding: requireSingle(bindings, label, 'edit picker handle binding') });
    }
  }
  const component = requireSingle(componentCandidates, label, 'prompt edit component');
  edits.push({ start: component.props.start + 1, end: component.props.start + 1, text: `${HANDLE_PROP},` });
  edits.push({
    start: component.binding.start,
    end: component.binding.end,
    text: `/*__byokEditModelHandle*/${source.slice(component.binding.start, component.binding.end)}??(globalThis.${EDIT_MODEL_MODE_HELPER}()?${HANDLE_PROP}:void 0)`,
  });

  const propCandidates = [];
  const propsPattern = /\bmodelConfigService\s*:\s*([A-Za-z_$][\w$]*)\.editServices\.modelConfigService/g;
  for (const match of source.matchAll(propsPattern)) {
    const objectStart = source.lastIndexOf('{', match.index);
    const props = parseExpression(source, objectStart);
    if (props.type !== 'ObjectExpression') continue;
    const propertyNames = props.properties.map(property => property.key?.name);
    if (['agentReference', 'composerId', 'initialText', 'onSubmit', 'modelConfigService']
      .every(propertyName => propertyNames.includes(propertyName))) {
      propCandidates.push({ props, runtime: match[1] });
    }
  }
  const editProps = requireSingle(propCandidates, label, 'prompt edit props');
  edits.push({
    start: editProps.props.start + 1,
    end: editProps.props.start + 1,
    text: `/*__byokEditModelProps*/${HANDLE_PROP}:globalThis.${EDIT_MODEL_MODE_HELPER}()?${editProps.runtime}.inputs.composerDataHandle():void 0,`,
  });

  const submitCandidates = [];
  const submitPattern = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*[A-Za-z_$][\w$]*\s*\?\s*[A-Za-z_$][\w$]*\.data\.modelConfig\s*:\s*[A-Za-z_$][\w$]*\.modelConfigService\.getModelConfig\(["']composer["']\)/g;
  for (const match of source.matchAll(submitPattern)) {
    const expressionStart = source.indexOf('=', match.index) + 1;
    const selection = parseExpression(source, expressionStart);
    if (selection.type !== 'ConditionalExpression' || selection.test.type !== 'Identifier'
      || !isMember(selection.consequent, 'modelConfig') || !isMember(selection.consequent.object, 'data')
      || selection.alternate.type !== 'CallExpression'
      || !isMember(selection.alternate.callee, 'getModelConfig')
      || !isMember(selection.alternate.callee.object, 'modelConfigService')
      || selection.alternate.arguments.length !== 1 || selection.alternate.arguments[0].value !== 'composer') continue;
    submitCandidates.push(selection);
  }
  const submitSelection = requireSingle(submitCandidates, label, 'edited message model selection');
  const sessionModel = source.slice(submitSelection.consequent.start, submitSelection.consequent.end);
  const globalModel = source.slice(submitSelection.alternate.start, submitSelection.alternate.end);
  edits.push({
    start: submitSelection.alternate.start,
    end: submitSelection.alternate.end,
    text: `(/*__byokEditModelSubmit*/globalThis.${EDIT_MODEL_MODE_HELPER}()?${sessionModel}:void 0)??${globalModel}`,
  });

  edits.sort((left, right) => right.start - left.start);
  let patched = source;
  for (const edit of edits) {
    patched = patched.slice(0, edit.start) + edit.text + patched.slice(edit.end);
  }
  // Validate the modified syntax locally; a workbench bundle is tens of megabytes.
  for (const node of [component.node, editProps.props, submitSelection]) {
    const shift = edits.filter(edit => edit.start < node.start)
      .reduce((total, edit) => total + edit.text.length - (edit.end - edit.start), 0);
    parseExpression(patched, node.start + shift);
  }
  return { source: patched, changed: true };
}
