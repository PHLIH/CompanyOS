import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

export const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

export function operationKey(method: string, path: string): string {
  return method.toUpperCase() + ' ' + path.replace(/\{[^}]+\}|(?<=\/):[^/]+/g, '{}').replace(/\/$/, '');
}

export type WireField = { types: string[]; optional: boolean };
export type SdkCall = {
  operation: string;
  source: string;
  responseTypes?: string[];
  fields?: Record<string, WireField>;
};

export function scanSdk(root: string): SdkCall[] {
  const sdk = join(root, 'packages/sdk');
  const config = ts.readConfigFile(join(sdk, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, sdk);
  const rest = join(sdk, 'src/core/rest');
  const files = readdirSync(rest, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .map((file) => join(rest, file));
  const program = ts.createProgram(files, options);
  const checker = program.getTypeChecker();
  const calls: SdkCall[] = [];

  function resolvePath(node: ts.Expression, visited = new Set<ts.Node>()): string | undefined {
    if (visited.has(node)) return;
    const seen = new Set(visited).add(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return resolvePath(node.expression, seen);
    if (ts.isConditionalExpression(node)) {
      const yes = resolvePath(node.whenTrue, seen)?.split('?')[0];
      const no = resolvePath(node.whenFalse, seen)?.split('?')[0];
      if (yes !== undefined && yes === no) return yes;
    }
    if (ts.isTemplateExpression(node)) {
      let path = node.head.text;
      for (const { expression, literal } of node.templateSpans) {
        const value = resolvePath(expression, seen);
        if (path === '' && value === undefined) return;
        path += (value ?? '{}') + literal.text;
      }
      return path;
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const decl = (symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)
        ?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer)
        return resolvePath(decl.initializer, seen);
    }
    if (ts.isCallExpression(node)) {
      const decl = checker.getResolvedSignature(node)?.declaration as ts.FunctionLikeDeclaration | undefined;
      if (
        decl?.getSourceFile().fileName === join(sdk, 'src/core/http/url.ts') &&
        decl.name &&
        ts.isIdentifier(decl.name) &&
        decl.name.text === 'querySuffix'
      )
        return '';
      const body = decl?.body;
      if (!body) return;
      if (ts.isExpression(body)) return resolvePath(body, seen);
      const returns = new Set<string | undefined>();
      function collectReturns(child: ts.Node) {
        if (ts.isReturnStatement(child)) {
          returns.add(child.expression && resolvePath(child.expression, seen));
        } else if (!ts.isFunctionLike(child)) {
          ts.forEachChild(child, collectReturns);
        }
      }
      ts.forEachChild(body, collectReturns);
      if (returns.size === 1) return returns.values().next().value;
    }
  }

  function primitiveTypes(type: ts.Type, response = false): string[] {
    if (type.isUnion())
      return [...new Set(type.types.flatMap((variant) => primitiveTypes(variant, response)))].sort();
    const f = type.flags;
    if (f & ts.TypeFlags.StringLike) return ['string'];
    if (f & ts.TypeFlags.NumberLike) return ['number'];
    if (f & ts.TypeFlags.BooleanLike) return ['boolean'];
    if (f & ts.TypeFlags.Null) return ['null'];
    if (f & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return response ? ['null'] : [];
    if (checker.isArrayType(type) || checker.isTupleType(type)) return ['array'];
    if (f & ts.TypeFlags.Object) return ['object'];
    return ['unknown'];
  }

  function fields(type: ts.Type, at: ts.Node, allowIntersection: boolean): SdkCall['fields'] {
    if (
      type.isUnion() ||
      (!(type.flags & ts.TypeFlags.Object) && !(allowIntersection && type.isIntersection())) ||
      checker.isArrayType(type) ||
      checker.isTupleType(type) ||
      checker.getIndexInfosOfType(type).length
    )
      return;
    return Object.fromEntries(
      checker.getPropertiesOfType(type).map((prop) => [
        prop.name,
        {
          types: primitiveTypes(checker.getTypeOfSymbolAtLocation(prop, at)),
          optional: Boolean(prop.flags & ts.SymbolFlags.Optional),
        },
      ]),
    );
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.arguments[0]) {
      const callee = node.expression;
      const method =
        ts.isIdentifier(callee) && callee.text === 'iamGet'
          ? 'get'
          : ts.isPropertyAccessExpression(callee) &&
              ts.isIdentifier(callee.expression) &&
              callee.expression.text === 'backendApi'
            ? callee.name.text
            : '';
      if (methods.has(method)) {
        const path = resolvePath(node.arguments[0])?.split('?')[0];
        if (path?.startsWith('/') && !path.startsWith('//')) {
          const typeNode = node.typeArguments?.[0];
          const responseType = typeNode && checker.getTypeFromTypeNode(typeNode);
          const variants = responseType?.isUnion() && responseType.types.some((type) =>
            checker.getPropertyOfType(type, 'held') ||
            (checker.getPropertyOfType(type, 'command_id') &&
              checker.getPropertyOfType(type, 'status') &&
              !checker.getPropertyOfType(type, 'deduped')) ||
            checker.getPropertyOfType(type, 'stored_in'),
          ) ? responseType.types : [responseType];
          for (const variant of variants) {
            calls.push({
              operation: operationKey(method, '/v1' + path),
              source: node.getSourceFile().fileName.slice(root.length + 1),
              responseTypes: responseType && primitiveTypes(responseType, true),
              fields: variant && typeNode && fields(variant, typeNode, variants.length > 1),
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  for (const file of files) visit(program.getSourceFile(file)!);
  return calls;
}

export type Schema = {
  $ref?: string;
  type?: string | string[];
  nullable?: boolean;
  anyOf?: Schema[];
  oneOf?: Schema[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean | Schema;
  required?: string[];
};

export function matchResponseVariants<T>(
  fields: Record<string, WireField>,
  peers: Record<string, WireField>[],
  variants: { schema: Schema; value: T }[],
): { schema: Schema; value: T }[] {
  if (peers.some((peer) => Object.hasOwn(peer, 'held')) &&
      variants.some(({ schema }) => Object.hasOwn(schema.properties ?? {}, 'held'))) {
    variants = variants.filter(({ schema }) =>
      Object.hasOwn(schema.properties ?? {}, 'held') === Object.hasOwn(fields, 'held'),
    );
    peers = peers.filter((peer) => Object.hasOwn(peer, 'held') === Object.hasOwn(fields, 'held'));
  }
  if (variants.length <= 1 || peers.length <= 1) return variants;
  function distance(schema: Schema, candidate: Record<string, WireField>) {
    const properties = schema.properties ?? {};
    return (
      Object.keys(properties).filter((key) => !Object.hasOwn(candidate, key)).length +
      Object.keys(candidate).filter((key) => !Object.hasOwn(properties, key)).length
    );
  }
  const matches = variants.filter(({ schema }) =>
    peers.every((peer) => distance(schema, fields) <= distance(schema, peer)),
  );
  if (matches.length) return matches;
  const closest = Math.min(...variants.map(({ schema }) => distance(schema, fields)));
  return variants.filter(({ schema }) => distance(schema, fields) === closest);
}

export function schemaTypes(schema: Schema, deref: (schema: Schema) => Schema): string[] {
  const s = deref(schema);
  const alternatives = s.anyOf ?? s.oneOf;
  const raw = alternatives
    ? alternatives.flatMap((variant) => schemaTypes(variant, deref))
    : typeof s.type === 'string'
      ? [s.type]
      : (s.type ?? [s.properties ? 'object' : 'unknown']);
  return [
    ...new Set([...raw.map((t) => (t === 'integer' ? 'number' : t)), ...(s.nullable ? ['null'] : [])]),
  ].sort();
}

export function compareFields(
  api: Schema,
  sdk: Record<string, WireField>,
  deref: (schema: Schema) => Schema,
  observed = false,
): string[] {
  if (!api.properties || api.additionalProperties) return [];
  const result: string[] = [];
  for (const [key, field] of Object.entries(api.properties)) {
    if (!Object.hasOwn(sdk, key)) {
      if (!observed || api.required?.includes(key))
        result.push(
          'SDK missing ' +
            key +
            ' (' +
            schemaTypes(field, deref).join('|') +
            (api.required?.includes(key) ? ', required)' : ', optional)'),
        );
      continue;
    }
    const wire = schemaTypes(field, deref);
    const declared = sdk[key];
    if (
      !wire.includes('unknown') &&
      !declared.types.includes('unknown') &&
      (observed
        ? declared.types.some((type) => !wire.includes(type))
        : wire.join('|') !== declared.types.join('|'))
    ) {
      result.push(key + ': API ' + wire.join('|') + ', SDK ' + declared.types.join('|'));
    }
    if (!observed && Boolean(api.required?.includes(key)) === declared.optional) {
      result.push(
        key + (declared.optional ? ': API required, SDK optional' : ': API optional, SDK required'),
      );
    }
  }
  for (const key of Object.keys(sdk))
    if (!Object.hasOwn(api.properties, key)) {
      result.push(
        'SDK-only ' +
          key +
          ' (' +
          sdk[key].types.join('|') +
          (sdk[key].optional ? ', optional)' : ', required)'),
      );
    }
  return result;
}
