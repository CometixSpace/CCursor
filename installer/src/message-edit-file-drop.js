import * as acorn from 'acorn';
import { full } from 'acorn-walk';

const PATCH_MARKER = '/*__byokEditFileDrop*/';
const COMPONENT_PATTERN = /\bfunction\s+[A-Za-z_$][\w$]*\s*\(\s*\{(?=[^}]*\binitialText\b)(?=[^}]*\binitialRichText\b)(?=[^}]*\bcomposerId\b)(?=[^}]*\bworkbench\b)/g;

export function hasMessageEditFileDrop(source) {
  return source.search(COMPONENT_PATTERN) !== -1;
}

export function isMessageEditFileDropPatched(source) {
  return source.includes(PATCH_MARKER);
}

function requireSingle(matches, label, target) {
  if (matches.length !== 1) {
    throw new Error(`${label}: expected one ${target}, found ${matches.length} (message edit file drop shape changed)`);
  }
  return matches[0];
}

function getProperty(node, propertyName) {
  return node.properties.find(property => property.type === 'Property'
    && !property.computed && property.key.name === propertyName);
}

function isEditRoot(node) {
  const className = getProperty(node, 'className');
  if (!className) return false;
  let found = false;
  full(className.value, child => {
    if (child.type === 'Literal' && child.value === 'prompt-edit-input') found = true;
  });
  return found;
}

/** Route workbench resource drags through the edit input's existing file mention handler. */
export function patchMessageEditFileDrop(source, label) {
  if (!hasMessageEditFileDrop(source) || isMessageEditFileDropPatched(source)) {
    return { source, changed: false };
  }

  const roots = [];
  for (const match of source.matchAll(COMPONENT_PATTERN)) {
    const component = acorn.parseExpressionAt(source, match.index, { ecmaVersion: 'latest', sourceType: 'module' });
    full(component.body, node => {
      if (node.type === 'ObjectExpression' && isEditRoot(node)) roots.push(node);
    });
  }
  const root = requireSingle(roots, label, 'prompt edit root');
  if (getProperty(root, 'onDragOverCapture') || getProperty(root, 'onDropCapture')) {
    throw new Error(`${label}: prompt edit root already has capture handlers (message edit file drop shape changed)`);
  }

  const dropHandlers = [];
  full(root, node => {
    if (node.type !== 'ObjectExpression' || !getProperty(node, 'onImageDrop') || !getProperty(node, 'onSubmit')) return;
    const drop = getProperty(node, 'onDrop');
    if (drop?.value.type === 'Identifier') dropHandlers.push(drop.value);
  });
  const dropHandler = requireSingle(dropHandlers, label, 'prompt edit file drop handler');
  const dropHandlerName = source.slice(dropHandler.start, dropHandler.end);
  // PromptInput already captures Files and handles images. Only bridge the missing workbench formats.
  const condition = 'Boolean(__byokEvent.dataTransfer?.types)&&!__byokEvent.dataTransfer.types.includes("Files")&&__byokEvent.dataTransfer.types.some(__byokType=>/^(codeeditors|resourceurls|codefiles)$/i.test(__byokType))';
  const capture = `${PATCH_MARKER}onDragOverCapture:__byokEvent=>{if(${condition}){__byokEvent.preventDefault();__byokEvent.stopPropagation();__byokEvent.dataTransfer.dropEffect="copy"}},onDropCapture:__byokEvent=>{if(${condition}){__byokEvent.preventDefault();__byokEvent.stopPropagation();${dropHandlerName}(__byokEvent)}},`;
  const patchedRoot = source.slice(root.start, root.start + 1) + capture + source.slice(root.start + 1, root.end);
  acorn.parseExpressionAt(patchedRoot, 0, { ecmaVersion: 'latest', sourceType: 'module' });
  return {
    source: source.slice(0, root.start) + patchedRoot + source.slice(root.end),
    changed: true,
  };
}
