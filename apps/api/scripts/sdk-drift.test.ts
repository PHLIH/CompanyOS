import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, mock, test } from 'bun:test';
import '@hono/zod-openapi';
import { filterSpecPaths, markWorkspaceAliases, restoreLegacyParamNames } from '../src/openapi';
import { RETIRED_ROUTES } from '../src/routes/retired';
import {
  compareFields,
  matchResponseVariants,
  methods,
  operationKey,
  scanSdk,
  schemaTypes,
  type Schema,
  type WireField,
} from './sdk-drift-scan';

type ApiResponse = { $ref?: string; content?: Record<string, { schema?: Schema }> };
type Operation = {
  'x-kortix-alias-of'?: string;
  responses?: Record<string, ApiResponse>;
};
type Document = {
  paths: Record<string, Record<string, Operation>>;
  components?: { schemas?: Record<string, Schema> };
};

const root = fileURLToPath(new URL('../../../', import.meta.url)).replace(/[\\/]$/, '');
const baseline = new URL('./sdk-drift-baseline.txt', import.meta.url);

function documentedResponseTypes(responses: ApiResponse[], deref: (schema: Schema) => Schema): string[] {
  const types = responses.flatMap(({ content, $ref }) => {
    if ($ref) return ['unknown'];
    if (!content || !Object.keys(content).length) return ['null'];
    const schema = content['application/json']?.schema;
    return schema ? schemaTypes(schema, deref) : [];
  });
  return [...new Set(types)].sort();
}

test('counts a bodyless success alongside a JSON success, but not a non-JSON body', () => {
  const json = { content: { 'application/json': { schema: { type: 'object' } } } };
  const binary = { content: { 'application/octet-stream': {} } };
  expect(documentedResponseTypes([json, {}, binary], (schema) => schema)).toEqual(['null', 'object']);
  expect(documentedResponseTypes([{}], (schema) => schema)).toEqual(['null']);
});

test('normalizes paths and compares missing, extra, optional, and retyped fields', () => {
  expect(operationKey('get', '/v1/workspaces/{workspaceId}/')).toBe(
    operationKey('GET', '/v1/workspaces/:projectId'),
  );
  expect(
    compareFields(
      {
        properties: {
          added: { type: 'string' },
          count: { type: 'integer' },
          required: { type: 'boolean' },
        },
        required: ['required'],
      },
      {
        count: { types: ['string'], optional: false },
        required: { types: ['boolean'], optional: true },
        removed: { types: ['string'], optional: true },
      },
      (schema) => schema,
    ),
  ).toEqual([
    'SDK missing added (string, optional)',
    'count: API number, SDK string',
    'count: API optional, SDK required',
    'required: API required, SDK optional',
    'SDK-only removed (string, optional)',
  ]);
});
test('matches SDK calls to their own success variant without hiding field drift', () => {
  const job = { job: { types: ['object'], optional: false }, warnings: { types: ['array'], optional: true } };
  const plan = {
    tasks: { types: ['array'], optional: false },
    warnings: { types: ['array'], optional: false },
  };
  const variants = [
    {
      value: 'job',
      schema: { properties: { job: { type: 'object' }, warnings: { type: 'array' } }, required: ['job'] },
    },
    {
      value: 'plan',
      schema: {
        properties: { tasks: { type: 'array' }, warnings: { type: 'array' } },
        required: ['tasks', 'warnings'],
      },
    },
  ];
  const matched = matchResponseVariants(job, [job, plan], variants);
  expect(matched.map(({ value }) => value)).toEqual(['job']);
  expect(compareFields(matched[0].schema, job, (schema) => schema)).toEqual([]);
  expect(
    compareFields(
      matched[0].schema,
      { ...job, warnings: { types: ['string'], optional: true } },
      (schema) => schema,
    ),
  ).toEqual(['warnings: API array, SDK string']);
});

test('matches a held write when only the held schema has comparable fields', () => {
  const applied = { name: { types: ['string'], optional: false } };
  const held = { held: { types: ['boolean'], optional: false } };
  const variants = [{ value: '202', schema: { properties: { held: { type: 'boolean' } } } }];
  expect(matchResponseVariants(applied, [applied, held], variants)).toEqual([]);
  expect(matchResponseVariants(held, [applied, held], variants)).toEqual(variants);
  expect(matchResponseVariants(applied, [applied], variants)).toEqual(variants);
});

test('preserves top-level types across documented variants', () => {
  expect(
    schemaTypes({ oneOf: [{ type: 'array' }, { type: 'object' }, { type: 'integer' }] }, (schema) => schema),
  ).toEqual(['array', 'number', 'object']);
});

test('SDK REST calls and response fields match the API', async () => {
  // The app registers image routes at import time. No image should be rendered by this check.
  mock.module('sharp', () => ({
    default: () => {
      throw new Error('Unexpected image rendering in SDK drift guard');
    },
  }));
  const { app } = await import('../src/app');
  const doc = restoreLegacyParamNames(
    markWorkspaceAliases(
      filterSpecPaths(
        app.getOpenAPI31Document({
          openapi: '3.1.0',
          info: { title: 'SDK drift', version: 'test' },
        }),
      ),
    ),
  ) as Document;
  const operations = new Map<string, Operation>();
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (methods.has(method)) operations.set(operationKey(method, path), operation);
    }
  }
  if (operations.size === 0) throw new Error('API OpenAPI document has no operations');

  function deref(schema: Schema): Schema {
    const ref = schema.$ref;
    return ref ? (doc.components?.schemas?.[ref.split('/').at(-1)!] ?? {}) : schema;
  }

  function canonical(key: string): string {
    const target = operations.get(key)?.['x-kortix-alias-of'];
    if (!target) return key;
    const [method, path] = target.split(' ');
    return operationKey(method, path);
  }

  const retired = new Set(RETIRED_ROUTES.map(([method, path]) => operationKey(method, path)));
  const served = new Set(
    app.routes.map(({ method, path }) => operationKey(method, path)).filter((key) => !retired.has(key)),
  );
  const findings = new Set<string>();
  const covered = new Set<string>();
  const calls = scanSdk(root);
  const fieldsByOperation = new Map<string, Record<string, WireField>[]>();
  const typesByOperation = new Map<string, Set<string>>();
  for (const { operation, fields, responseTypes } of calls) {
    if (responseTypes?.length && !responseTypes.includes('unknown')) {
      const types = typesByOperation.get(operation) ?? new Set<string>();
      for (const type of responseTypes) types.add(type);
      typesByOperation.set(operation, types);
    }
    if (fields) {
      const peers = fieldsByOperation.get(operation) ?? [];
      peers.push(fields);
      fieldsByOperation.set(operation, peers);
    }
  }
  let compared = 0;
  for (const call of calls) {
    const { operation, fields, responseTypes, source } = call;
    const op = operations.get(operation);
    if (!served.has(operation)) {
      findings.add('UNMATCHED ' + operation + ' — ' + source);
      continue;
    }
    covered.add(canonical(operation));
    if (!op || !responseTypes) continue;
    const success = Object.entries(op.responses ?? {}).filter(([status]) => /^2\d\d$/.test(status));
    const documentedTypes = documentedResponseTypes(
      success.map(([, response]) => response),
      deref,
    );
    const sdkTypes = [...(typesByOperation.get(operation) ?? [])].sort();
    if (
      documentedTypes.length &&
      !documentedTypes.includes('unknown') &&
      sdkTypes.length &&
      documentedTypes.join('|') !== sdkTypes.join('|')
    ) {
      findings.add(
        'RESPONSE ' +
          operation +
          ' — ' +
          source +
          ' — top-level type: API ' +
          documentedTypes.join('|') +
          ', SDK ' +
          sdkTypes.join('|'),
      );
    }
    if (!fields) continue;
    const objects: { schema: Schema; value: string }[] = [];
    for (const [status, response] of success) {
      const schema = response.content?.['application/json']?.schema;
      if (!schema) continue;
      const object = deref(schema);
      const variants = object.anyOf ?? object.oneOf ?? [object];
      for (const [index, variant] of variants.entries()) {
        const shape = deref(variant);
        if (!shape.properties || shape.additionalProperties) continue;
        const label = variants.length === 1 ? status : status + ':' + (index + 1);
        objects.push({ schema: shape, value: label });
      }
    }
    for (const { schema, value } of matchResponseVariants(
      fields,
      fieldsByOperation.get(operation) ?? [],
      objects,
    )) {
      compared++;
      for (const error of compareFields(schema, fields, deref)) {
        findings.add('RESPONSE ' + operation + ' [' + value + '] — ' + source + ' — ' + error);
      }
    }
  }
  for (const key of operations.keys()) {
    if (key === canonical(key) && !covered.has(key)) findings.add('UNWRAPPED ' + key);
  }

  // Exercise a stateless handler through the real router. OpenAPI alone cannot
  // see a field added to c.json() while the route's schema stays unchanged.
  const providerPath = '/v1/setup/sandbox-providers';
  const providerSchema = operations.get(operationKey('get', providerPath))?.responses?.['200']?.content?.[
    'application/json'
  ]?.schema;
  if (!providerSchema) throw new Error('Run the guard with the self-host setup routes enabled');
  const { setupApp } = await import('../src/setup');
  const response = await setupApp.request('http://localhost/sandbox-providers');
  if (response.status !== 200) throw new Error(providerPath + ': expected HTTP 200, got ' + response.status);
  const body: unknown = await response.json();
  const jsonType = (value: unknown) =>
    value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const expectedTypes = schemaTypes(providerSchema, deref);
  const runtimeErrors: string[] = [];
  if (!expectedTypes.includes(jsonType(body))) {
    runtimeErrors.push('top-level type: API ' + expectedTypes.join('|') + ', handler ' + jsonType(body));
  } else if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const actual = Object.fromEntries(
      Object.entries(body).map(([key, value]) => [key, { optional: false, types: [jsonType(value)] }]),
    );
    runtimeErrors.push(...compareFields(deref(providerSchema), actual, deref, true));
  }
  if (runtimeErrors.length)
    throw new Error(
      'HANDLER GET ' + providerPath + '\n' + runtimeErrors.join('\n').replaceAll('SDK', 'handler'),
    );

  const sorted = [...findings].sort();
  console.log(
    'SDK drift: ' +
      operations.size +
      ' documented operations, ' +
      calls.length +
      ' resolved SDK calls, ' +
      compared +
      ' response comparisons',
  );
  const existing = readFileSync(baseline, 'utf8').split(/\r?\n/);
  if (process.env.WRITE_SDK_DRIFT_BASELINE === '1') {
    const header = existing.filter((line) => line.startsWith('#'));
    writeFileSync(baseline, [...header, '', ...sorted, ''].join('\n'));
    console.log('Wrote ' + sorted.length + ' existing discrepancies; review every changed line.');
  } else {
    const allowed = new Set(existing.filter((line) => line && !line.startsWith('#')));
    const newFindings = sorted.filter((line) => !allowed.has(line));
    if (newFindings.length) {
      throw new Error(
        'New SDK/API drift:\n' +
          newFindings.join('\n') +
          '\nAlign the API, schema and SDK, or document an intentional exception.',
      );
    } else {
      console.log('No new SDK/API drift (' + sorted.length + ' existing discrepancies).');
    }
  }
}, 30_000);
