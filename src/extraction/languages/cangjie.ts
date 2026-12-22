import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

/**
 * Cangjie (仓颉, `.cj`) — the ide4cj/tree-sitter-cangjie grammar (the same one
 * Zed and cangjie.nvim ship; vendored wasm, see docs/grammars/…).
 *
 * The grammar is field-friendly — every declaration carries `name`,
 * `parameters`, `body` — so most of the config is the plain node-type map.
 * The shapes worth calling out:
 *
 *   - Calls are NOT `call_expression`: a call is a `postfix_expression` whose
 *     `suffix` field is a `call_suffix` (`f(1)`, `obj.m(1)`, `Pkg.T.m(1)`).
 *     The trailing-lambda form `f() { x => … }` puts the lambda INSIDE the
 *     call_suffix, so nested calls attribute to the right caller. The
 *     callee-name logic lives HERE (cangjieCalleeName): `callTypes` routes
 *     the node to the shared extractCall, which delegates to the
 *     extractBareCall hook for the name and owns the emission — bodies and
 *     declaration level alike, one call path.
 *   - `class C <: Base & Iface` — each supertype is a `superclass` child of
 *     the type header (renamed from `super_or_interface` so the shared
 *     extractInheritance list handles it), read by its first named child.
 *   - `extend C { func m() {} }` — the Rust `impl` model: the extend emits no
 *     node; its members are functions whose getReceiverType walks up to the
 *     extend_definition, so `obj.m()` resolves against the extended type.
 *   - Constructors: `init(…) {}` and the primary `C(…) { … }` (the class name
 *     in field `class_name`, the body is NOT a block — resolveBody returns the
 *     node itself so the body statements still walk).
 *   - One node serves two scopes: `variable_declaration` is a local inside a
 *     function/lambda body (visited, not extracted — the visitNode hook), a
 *     `field` inside a class-like body (fieldTypes), and a variable/constant
 *     at the top level.
 *   - Soft modifiers (`public`/`private`/`protected`/`internal`/`abstract`/
 *     `open`/`sealed`/`override`/`static`/`const`/`mut`/`unsafe`) all land in
 *     one `modifiers` node, so getVisibility/isStatic/isConst read its text.
 *     Default visibility is `internal` (the language's default access).
 *   - `@Macro`-decorated declarations parse as `decorated_declaration`
 *     wrappers; extractModifiers surfaces the macro names on the wrapped
 *     node's decorators list (the arkts pattern).
 *   - `operator func +` — named `operator +` so symbolic overloads are
 *     findable (the C++ spelling).
 */

const NON_CLASS_RETURN_TYPES = new Set(['Unit', 'Nothing']);

/** Decorator marking a `foreign func` — a declaration of a C function. */
const CANGJIE_FOREIGN_MARKER = 'foreign';

/** A type spelling's base name: the last `.`/`::` segment, generic args off. */
function baseSpelling(text: string): string {
  return text.split(/::|\./).pop()!.split('<')[0]!.trim();
}

/** The text of every `modifiers` child of `node` concatenated ("" when none). */
function modifierText(node: SyntaxNode): string {
  let text = '';
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child?.type === 'modifiers') text += ' ' + child.text;
  }
  return text.trim();
}

/**
 * The bare class name a chained `Foo.make().next()` could be called on —
 * the declared return type unwrapped to its last segment. `Unit` /
 * `Nothing` and non-simple types (lambdas, tuples, function types) yield
 * undefined, as does an omitted return.
 */
function cangjieReturnType(node: SyntaxNode, source: string): string | undefined {
  const returnType = getChildByField(node, 'return_type');
  const type = returnType ? getChildByField(returnType, 'type') : null;
  if (!type) return undefined;
  const name = cangjieBaseTypeName(type, source);
  if (!name || NON_CLASS_RETURN_TYPES.has(name)) return undefined;
  return name;
}

/** The last `.`-segment of a type node's written name, when simple enough. */
function cangjieBaseTypeName(typeNode: SyntaxNode, source: string): string | undefined {
  const text = getNodeText(typeNode, source).trim();
  const last = text.split('.').pop()?.trim();
  if (!last || !/^[A-Za-z_]\w*$/.test(last)) return undefined;
  return last;
}

/**
 * True when a `variable_declaration` sits in executable code — a function
 * body, constructor, getter/setter or lambda — i.e. it declares a LOCAL. The
 * ancestor walk stops at class-like bodies (`declaration_body`), so a
 * class-body `var` is a field, and the primary constructor's `{ … }` body
 * (whose statements are direct children of `primary_init`, not a block)
 * counts as executable via the primary_init itself.
 */
function isLocalDeclaration(node: SyntaxNode): boolean {
  for (let p = node.parent; p; p = p.parent) {
    const t = p.type;
    if (t === 'block' || t === 'lambda_expression' || t === 'primary_init') return true;
    if (t === 'declaration_body' || t === 'enum_body' || t === 'source_file') return false;
  }
  return false;
}

/** The type a literal receiver carries — String for string literals, the
 * numeric defaults for bare numbers, Bool for booleans. Suffixed and exotic
 * literals return undefined and their calls stay unresolved, honestly. */
function cangjieLiteralReceiverType(node: SyntaxNode): string | undefined {
  switch (node.type) {
    case 'string_literal':
    case 'multiline_string_literal':
      return 'String';
    case 'integer_literal':
      return 'Int64';
    case 'float_literal':
      return 'Float64';
    case 'boolean_literal':
      return 'Bool';
    default:
      return undefined;
  }
}

/** A bare callee sits in a FIELDLESS `postfix_expression` wrapper — unwrap it. */
function unwrapFieldlessPostfix(n: SyntaxNode | null): SyntaxNode | null {
  return n && n.type === 'postfix_expression' && n.namedChildCount === 1
    ? (n.namedChild(0) ?? n)
    : n;
}

/** Whether a `variable_declaration` is written `const` — the keyword is an
 * anonymous token right after any `modifiers`. */
function isConstDeclaration(node: SyntaxNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    if (child.type === 'modifiers') continue;
    return child.text === 'const';
  }
  return false;
}

/** The declared access of a declaration node, from its `modifiers` children;
 * cangjie's default (and explicit `internal`) is module-wide. */
function declaredVisibility(node: SyntaxNode): 'public' | 'private' | 'protected' | 'internal' {
  const text = modifierText(node);
  if (text.includes('public')) return 'public';
  if (text.includes('private')) return 'private';
  if (text.includes('protected')) return 'protected';
  return 'internal';
}

/**
 * The `Widget` / `Widget.make` a chained receiver was constructed from —
 * `Widget().tuned()` / `Widget.make().tuned()`: a capitalized bare call, or a
 * capitalized class plus one member (the static-factory form). Any other
 * receiver — an instance chain (`obj.m().n()`), a call result, an index,
 * a parenthesized value — yields null and keeps the bare member name, exactly
 * as the lowercase-receiver Java/Kotlin chains do.
 */
function cangjieConstructedReceiverText(receiver: SyntaxNode, source: string): string | null {
  const innerBase = unwrapFieldlessPostfix(getChildByField(receiver, 'base'));
  if (innerBase?.type === 'identifier' && /^[A-Z]/.test(getNodeText(innerBase, source))) {
    return getNodeText(innerBase, source);
  }
  if (innerBase?.type === 'postfix_expression') {
    const factoryReceiver = unwrapFieldlessPostfix(getChildByField(innerBase, 'base'));
    const factoryMember = getChildByField(innerBase, 'suffix');
    if (
      factoryReceiver?.type === 'identifier' &&
      /^[A-Z]/.test(getNodeText(factoryReceiver, source)) &&
      factoryMember?.type === 'field_access'
    ) {
      const memberName = factoryMember.namedChildren.find(
        (c: SyntaxNode) => c.type === 'identifier',
      );
      if (memberName) {
        return `${getNodeText(factoryReceiver, source)}.${getNodeText(memberName, source)}`;
      }
    }
  }
  return null;
}

/**
 * The callee name a cangjie call resolves as, or undefined when the
 * `postfix_expression` is not a call (its suffix is a member/index read or it
 * is a bare value). A call is `postfix_expression` whose `suffix` is a
 * `call_suffix` (or a `quest_access` packing one), a bare callee sits in a
 * FIELDLESS postfix wrapper, and `obj?.m(1)` nests the member under the
 * quest.
 */
function cangjieCalleeName(node: SyntaxNode, source: string): string | undefined {
  const suffix = getChildByField(node, 'suffix');
  if (!suffix) return undefined;
  // `obj?.m(1)` → quest_access(field_access, call_suffix)
  const isQuestCall =
    suffix.type === 'quest_access' &&
    suffix.namedChildren.some((c: SyntaxNode) => c.type === 'call_suffix');
  if (suffix.type !== 'call_suffix' && !isQuestCall) return undefined;
  const base = unwrapFieldlessPostfix(getChildByField(node, 'base'));
  if (!base) return undefined;

  // A generic constructor `ArrayList<Int64>()`: the type arguments wrap the
  // callee as a postfix suffix — unwrap to the bare name so the ctor call
  // records and resolves exactly like `Foo()`.
  let calleeBase = base;
  if (
    calleeBase.type === 'postfix_expression' &&
    getChildByField(calleeBase, 'suffix')?.type === 'type_arguments'
  ) {
    calleeBase = unwrapFieldlessPostfix(getChildByField(calleeBase, 'base')) ?? calleeBase;
  }

  let calleeName = '';
  if (calleeBase.type === 'identifier' || calleeBase.type === 'package_identifier') {
    // Bare call: `f(…)` — or a constructor call `Foo(…)`, which resolution
    // treats Python-style (a bare name may target the class node).
    calleeName = getNodeText(calleeBase, source);
  } else if (calleeBase.type === 'postfix_expression') {
    // `obj.m(…)`: the receiver's suffix holds the member (`field_access`
    // for `.` — its identifier child; `scope_resolution` for `::`).
    const member = getChildByField(calleeBase, 'suffix');
    const receiver = unwrapFieldlessPostfix(getChildByField(calleeBase, 'base'));
    const memberNameNode =
      member && (member.type === 'field_access' || member.type === 'scope_resolution')
        ? member
        : isQuestCall
          ? suffix.namedChildren.find((c: SyntaxNode) => c.type === 'field_access')
          : null;
    const memberName = memberNameNode
      ? memberNameNode.namedChildren.find((c: SyntaxNode) => c.type === 'identifier')
      : null;
    const name = memberName ? getNodeText(memberName, source) : '';
    if (name) {
      if (receiver?.type === 'this_super_expression') {
        // `this.m()` / `super.m()` — implicit self; the bare name resolves
        // in the enclosing class's scope.
        calleeName = name;
      } else if (receiver?.type === 'identifier') {
        calleeName = `${getNodeText(receiver, source)}.${name}`;
      } else if (
        receiver?.type === 'postfix_expression' &&
        getChildByField(receiver, 'suffix')?.type === 'call_suffix'
      ) {
        // A CONSTRUCTED or fluent receiver (`Widget().tuned()`,
        // `Widget.make().tuned()`): encode `Widget().tuned` /
        // `Widget.make().tuned` — the matchDottedCallChain forms
        // (CONSTRUCTS_VIA_BARE_CALL family: Kotlin/Swift/Scala/Dart) that
        // infer the receiver as the constructed class (or what the factory
        // returns) and validate the method on it.
        const innerText = cangjieConstructedReceiverText(receiver!, source);
        calleeName = innerText ? `${innerText}().${name}` : name;
      } else if (receiver && getNodeText(receiver, source).includes('::')) {
        // An organization-qualified path (`org::pkg.Type.m()`): the `::`
        // spelling is the FULLY-QUALIFIED form — exact by nature, unlike a
        // multi-dot field chain — so keep the whole path for the resolver
        // to walk package-prefix first.
        calleeName = `${getNodeText(receiver, source)}.${name}`;
      } else if (receiver && cangjieLiteralReceiverType(receiver)) {
        // A literal receiver (`"hi".hashCode()`, `1.toString()`): the
        // literal's type is known at parse time, so encode the constructed
        // form (`String().hashCode`) — the stdlib member table reads the
        // receiver straight out of the reference, the same route a
        // `Widget().tuned` call takes.
        calleeName = `${cangjieLiteralReceiverType(receiver)}().${name}`;
      } else {
        // A longer chain (`a.b.m()`, `obj.m().n()`) or a package-qualified
        // path — drop the receiver and keep the member name, which
        // resolves when unambiguous (same policy as the one-dot
        // receiver regex: multi-dot receivers are not matched).
        calleeName = name;
      }
    }
    // A non-member receiver (call result, index, parenthesized) has no
    // static name to link — the walker still descends into its children.
  }
  return calleeName || undefined;
}

export const cangjieExtractor: LanguageExtractor = {
  // `main_definition` is `func main` with the keyword as its name — resolveName
  // supplies "main". `operator_function_definition` names `operator +`.
  functionTypes: ['function_definition', 'operator_function_definition', 'main_definition'],
  classTypes: ['class_definition'],
  methodTypes: ['function_definition', 'operator_function_definition', 'init', 'primary_init', 'finalizer'],
  interfaceTypes: ['interface_definition'],
  structTypes: ['struct_definition'],
  enumTypes: ['enum_definition'],
  // enum_body's constants ARE bare identifiers (the `enum_constant` field
  // labels them without a wrapper node); they are extracted by the visitNode
  // hook below, which also gives each constructor its enum's visibility —
  // so enumMemberTypes stays empty and the shared member path is never used.
  enumMemberTypes: [],
  typeAliasTypes: ['type_alias'],
  importTypes: ['import_list'],
  // Calls route through the standard dispatch: `callTypes` names the node,
  // `extractCall` delegates to `extractBareCall` for the name (the language's
  // own callee logic — the shared call path needs no cangjie branch), and a
  // declined node (`obj.m` member read) emits nothing. The hook serves both
  // walkers — the body walker's fallback and extractCall's delegation.
  callTypes: ['postfix_expression'],
  extractBareCall: (node, source) =>
    node.type === 'postfix_expression' ? cangjieCalleeName(node, source) : undefined,
  variableTypes: ['variable_declaration'],
  fieldTypes: ['variable_declaration'],
  propertyTypes: ['property_definition'],

  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',

  resolveName: (node, source) => {
    switch (node.type) {
      case 'main_definition':
        return 'main';
      case 'init':
        return 'init';
      case 'finalizer':
        // `~init()` — the source spelling, the way `init` keeps its keyword.
        return '~init';
      case 'primary_init': {
        // The primary constructor's name is the class name — the `class_name`
        // child carries no field label here (the `name` field exists only on
        // class_definition's type header), so find it by type.
        const nameNode = node.namedChildren.find((c) => c.type === 'class_name');
        return nameNode ? getNodeText(nameNode, source) : undefined;
      }
      case 'operator_function_definition': {
        // `operator func +` — the `name` field is the bare operator token;
        // spell it `operator +` (the conventional, searchable form).
        const nameNode = getChildByField(node, 'name');
        const op = nameNode ? getNodeText(nameNode, source) : '';
        return op ? `operator ${op}` : undefined;
      }
      default:
        return undefined;
    }
  },

  // `Foo(…) { … }` — the primary constructor's body is not a `block` node
  // (statements are direct children), so return the node itself to keep the
  // body's statements walking under the constructor's scope.
  // `main() { … }` — the grammar leaves main's block unlabeled, so find it by
  // type. Everything else uses the `body` field.
  resolveBody: (node) => {
    if (node.type === 'primary_init') return node;
    // The finalizer's block is unlabeled too (`finalizer: seq('~', INIT, '(', ')', block)`).
    if (node.type === 'main_definition' || node.type === 'finalizer') {
      return node.namedChildren.find((c) => c.type === 'block') ?? null;
    }
    return null;
  },

  getReturnType: cangjieReturnType,

  getSignature: (node, source) => {
    if (node.type === 'primary_init') {
      const params = node.namedChildren.find((c) => c.type === 'primary_init_parameter_list');
      return params ? getNodeText(params, source) : undefined;
    }
    const params = getChildByField(node, 'parameters');
    if (!params) return undefined;
    const returnType = getChildByField(node, 'return_type');
    let sig = getNodeText(params, source);
    if (returnType) sig += ': ' + getNodeText(returnType, source).replace(/^:\s*/, '');
    return sig;
  },

  getVisibility: declaredVisibility,

  isStatic: (node) => modifierText(node).includes('static'),

  isConst: isConstDeclaration,

  // `internal` (the default) is visible project-wide — everything but
  // private/protected is a cross-file candidate.
  isExported: (node) => {
    const visibility = modifierText(node);
    return !visibility.includes('private') && !visibility.includes('protected');
  },

  // `@Macro`-decorated declarations: the `decorated_declaration` wrapper holds
  // the macro_decorator children, and a few rules take them inline (enum
  // constants, parameters) — surface the macro names on the node's decorators
  // list, the arkts collectDecoratorNames pattern.
  extractModifiers: (node) => {
    const names: string[] = [];
    const collect = (n: SyntaxNode) => {
      for (let i = 0; i < n.namedChildCount; i++) {
        const child = n.namedChild(i);
        if (child?.type !== 'macro_decorator') continue;
        const macroName = child.namedChildren.find((c) => c.type === 'macro_name');
        if (!macroName) continue;
        // A decorator with a string argument names its interop target —
        // `@Java["java.lang.String"]` pairs the mirror with that class.
        // Surface the pair key (`Java:java.lang.String`); any other
        // argument rides with its text too — `@When[os == "linux"]` and
        // `@Macro[Showcase]` become `When:os == "linux"` and
        // `Macro:Showcase`, the conditional-compilation gating queryable;
        // an argument-less decorator keeps its bare name.
        const body = child.namedChildren.find((c) => c.type === 'macro_attribute_body');
        const literal = body?.namedChildren.find((c) => c.type === 'postfix_expression')
          ?.namedChildren.find((c) => c.type === 'string_literal');
        if (literal) {
          const arg = literal.text.replace(/^"|"$/g, '');
          names.push(`${macroName.text}:${arg}`);
        } else if (body && body.text.trim()) {
          names.push(`${macroName.text}:${body.text.trim().replace(/^\[/, '').replace(/\]$/, '')}`);
        } else {
          names.push(macroName.text);
        }
      }
    };
    // Direct inline decorators (if any).
    collect(node);
    // The wrapper case — `decorated_declaration(macro_decorator…, decl)`.
    // A foreign_declaration may sit between the declaration and its @Macro
    // wrapper (`@Java[...] public foreign class JString`).
    let wrapper = node.parent;
    // `foreign func f()` / `foreign class C` / the `foreign { … }` block —
    // a declaration of a C-side or interop function with no cangjie body.
    // The block form's members hang off the declaration's body, so the walk
    // hops through it.
    for (
      let p = node.parent;
      p && (p.type === 'foreign_declaration' || p.type === 'declaration_body');
      p = p.parent
    ) {
      if (p.type === 'foreign_declaration') {
        names.push(CANGJIE_FOREIGN_MARKER);
        break;
      }
    }
    if (wrapper?.type === 'foreign_declaration') wrapper = wrapper.parent;
    if (wrapper?.type === 'decorated_declaration') collect(wrapper);
    // The multiplatform modifiers: `common` marks the platform-independent
    // declaration, `specific` its per-target implementations — the same
    // expect/actual model Kotlin's decorators drive. They ride the
    // modifiers node, so they are read off its text.
    const mods = node.namedChildren.find((c) => c.type === 'modifiers');
    const modsText = mods ? ' ' + mods.text + ' ' : '';
    if (/\scommon\s/.test(modsText)) names.push('common');
    if (/\sspecific\s/.test(modsText)) names.push('specific');
    // An extend's member carries its conformance trail on decorators —
    // `extend Int64 <: Countable { func count() }` marks the member
    // 'extend:Int64' + 'conforms:Countable'. The interface-dispatch
    // synthesizer pairs it with the interface's methods even when the
    // extended type is a builtin (no node) or declared in another file,
    // and a receiver typed by the extended type finds the member by it.
    for (let p = node.parent; p; p = p.parent) {
      if (p.type !== 'extend_definition') continue;
      const extendType = p.namedChildren.find((c) => c.type === 'extend_type');
      const typeNameNode = extendType?.namedChildren.find((c) =>
        c.type === 'type_name' || c.type === 'scoped_identifier' || c.type === 'identifier' ||
        c.type === 'Int64' || c.type === 'Int8' || c.type === 'Int16' || c.type === 'Int32' ||
        c.type === 'IntNative' || c.type === 'UInt8' || c.type === 'UInt16' || c.type === 'UInt32' ||
        c.type === 'UInt64' || c.type === 'UIntNative' || c.type === 'Float16' || c.type === 'Float32' ||
        c.type === 'Float64' || c.type === 'Rune' || c.type === 'Bool' || c.type === 'Unit' || c.type === 'Nothing'
      );
      if (typeNameNode) names.push(`extend:${baseSpelling(typeNameNode.text)}`);
      for (const sup of p.namedChildren) {
        if (sup.type !== 'superclass') continue;
        const supName = sup.namedChildren.find((c) => c.type === 'identifier' || c.type === 'scoped_identifier');
        if (supName) names.push(`conforms:${baseSpelling(supName.text)}`);
      }
      break;
    }
    return names.length > 0 ? names : undefined;
  },

  // One node, three scopes. A local (function/lambda/primary-init body) walks
  // its initializer but creates no node. A top-level `let/var/const` becomes a
  // variable/constant node here — the core's generic variable path expects a
  // bare `identifier` child, but cangjie wraps the name in `variable_name`.
  // A class-body declaration falls through to the fieldTypes ladder.
  // An enum CONSTRUCTOR reference (`case Red(x)`, `case Color.Green`,
  // `let Green(y) <- c` — the grammar only mints enum_constructor nodes in
  // pattern positions), unlike a bare `Color.Red` member read, which stays
  // reference-free (the tree cannot tell a property from a ctor there).
  // A BARE case pattern (`case Red`) parses as a var_binding_pattern — the
  // grammar cannot tell a constructor from a fresh binding, so the reference
  // is emitted anyway and RESOLUTION reclassifies it, exactly as cjls's
  // lookUp does: a visible constructor makes it a ctor use; a name nothing
  // declares (a real fresh binding) leaves a dead ref, which costs nothing.
  visitNode: (node, ctx) => {
    // `foreign func f(...)` and the `foreign { … }` block of them: C
    // declarations the compiler links against, with no cangjie body. Each
    // inner function_definition extracts as a function marked 'foreign' so
    // the FFI synthesizer can pair it with the same-named C/C++
    // definition; nothing inside needs walking (there are no bodies).
    if (node.type === 'foreign_declaration') {
      const body = node.namedChildren.find((c) => c.type === 'declaration_body');
      const decls = body
        ? body.namedChildren.filter((c) => c.type === 'function_definition')
        : node.namedChildren.filter((c) => c.type === 'function_definition');
      // The func forms extract here (marked foreign). A class/interface/
      // variable inside (`public foreign class JString`) falls through to
      // the generic walk, which extracts it via the type lists — its
      // 'foreign' marker comes from extractModifiers.
      if (decls.length === 0) return false;
      for (const fn of decls) {
        const nameNode = fn.childForFieldName('name');
        if (!nameNode) continue;
        // No explicit marker: extractModifiers derives 'foreign' from the
        // declaration's parent for every form.
        ctx.createNode('function', getNodeText(nameNode, ctx.source), fn);
      }
      return true;
    }
    // An enum constructor (`| A`, `| B(Int64)` — a bare identifier child of
    // the enum body) carries its enum's visibility (cjls: "constructors
    // retain the enum's visibility for exports" — D46/N44): the enum is on
    // the scope stack while its body visits, and its already-computed
    // visibility is what the member inherits. Without it a member of a
    // `private enum` would read as project-visible.
    if (node.type === 'identifier' && node.parent?.type === 'enum_body') {
      // An enum constructor (`| A`, `| B(Int64)` — a bare identifier child of
      // the enum body) carries its enum's visibility (cjls: "constructors
      // retain the enum's visibility for exports" — D46/N44). The enum
      // declaration is the body's parent — the `@Macro` wrapper wraps the
      // declaration, not the body — so the modifiers on it answer directly.
      const enumNode = node.parent.parent;
      ctx.createNode('enum_member', getNodeText(node, ctx.source), node, {
        visibility: enumNode ? declaredVisibility(enumNode) : undefined,
      });
      return true;
    }
    if (node.type === 'enum_constructor' || node.type === 'case_pattern') {
      const caller = ctx.nodeStack[ctx.nodeStack.length - 1];
      if (caller) {
        const nameNode =
          node.type === 'enum_constructor'
            ? node
            : node.namedChildren.find((c) => c.type === 'var_binding_pattern');
        if (nameNode) {
          ctx.addUnresolvedReference({
            fromNodeId: caller,
            referenceName: getNodeText(nameNode, ctx.source),
            referenceKind: 'references',
            line: nameNode.startPosition.row + 1,
            column: nameNode.startPosition.column,
          });
        }
      }
      return false;
    }
    if (node.type !== 'variable_declaration') return false;
    if (isLocalDeclaration(node)) {
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child) ctx.visitNode(child);
      }
      return true;
    }
    for (let p = node.parent; p; p = p.parent) {
      if (p.type === 'declaration_body' || p.type === 'enum_body') return false; // a field
      if (p.type === 'source_file') break;
    }
    const nameNode = getChildByField(node, 'name');
    const name = nameNode ? getNodeText(nameNode, ctx.source) : '';
    if (name && /^[A-Za-z_]\w*$/.test(name)) {
      const isConst = isConstDeclaration(node);
      const typeNode = getChildByField(node, 'type');
      const varNode = ctx.createNode(isConst ? 'constant' : 'variable', name, node, {
        signature: typeNode ? getNodeText(typeNode, ctx.source) : undefined,
      });
      if (varNode) {
        ctx.pushScope(varNode.id);
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          if (child) ctx.visitNode(child);
        }
        ctx.popScope();
      }
    } else {
      // Destructuring patterns (`let (a, b) = …`) — no node, but the
      // initializer still walks.
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child) ctx.visitNode(child);
      }
    }
    return true;
  },

  // `extend C { func m() }` — the Rust impl model: the member's receiver is
  // the extended type, so `obj.m()` resolves against C's method set.
  getReceiverType: (node, source) => {
    for (let p = node.parent; p; p = p.parent) {
      if (p.type === 'extend_definition') {
        const extendType = p.namedChildren.find((c) => c.type === 'extend_type');
        const typeName = extendType?.namedChildren.find((c) =>
          c.type === 'type_name' || c.type === 'scoped_identifier' || c.type === 'identifier',
        );
        return typeName ? cangjieBaseTypeName(typeName, source) : undefined;
      }
    }
    return undefined;
  },

  packageTypes: ['package_declaration'],
  extractPackage: (node, source) => {
    const nameNode = getChildByField(node, 'package_name');
    return nameNode ? getNodeText(nameNode, source) : null;
  },

  // `import a.b.c` | `import a.b.*` | `import a.b.{x as y}` — every form has a
  // `package_name` field (directly on the import_list, or on its package_full /
  // sub_group_of_package child); the module is that package path, star and
  // group suffixes stripped.
  extractImport: (node, source) => {
    const first = node.namedChild(0);
    let nameNode =
      getChildByField(node, 'package_name') ??
      (first ? getChildByField(first, 'package_name') : null);
    if (!nameNode && first?.type === 'package_group') {
      // A bare group `import {x, y}` (no package prefix) — resolve by the
      // first member's package name, if any.
      const member = first.namedChild(0);
      nameNode = member ? getChildByField(member, 'package_name') : null;
    }
    if (!nameNode) return null;
    const moduleName = getNodeText(nameNode, source).replace(/\.\*$/, '');
    if (!moduleName) return null;
    const importText = getNodeText(node, source).trim();
    return { moduleName, signature: importText };
  },
};
