import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from '@medusajs/framework/zod';
import { Ajv } from 'ajv';
import type { ErrorObject } from 'ajv';
import addFormats from 'ajv-formats';

const bodySchema = z.looseObject({
  $ref: z.string().optional(),
  name: z.string().optional(),
  in: z.string().optional(),
  required: z.unknown().optional(),
  schema: z.looseObject({ type: z.unknown().optional() }).optional(),
  content: z.record(z.string(), z.looseObject({ schema: z.unknown().optional() })).optional(),
});
const operationSchema = z.looseObject({
  parameters: z.array(bodySchema).optional(),
  requestBody: bodySchema.optional(),
  responses: z.record(z.string(), bodySchema),
});
const specSchema = z.looseObject({
  paths: z.record(z.string(), z.record(z.string(), operationSchema)),
  components: z.record(z.string(), z.record(z.string(), bodySchema)),
});
const sourceSchema = z.looseObject({ files: z.record(z.string(), z.string()) });
const webhookRequestSchema = z.looseObject({
  webhook_event: z.looseObject({ event_type: z.string().optional(), resource: z.unknown().optional() }).optional(),
});
type Operation = z.infer<typeof operationSchema>;
type Spec = z.infer<typeof specSchema>;
type Exchange = { method: string; path: string; body: string | undefined; status: number; reply: unknown };
type WebhookRequest = z.infer<typeof webhookRequestSchema>;

const SPEC_NAMES = [
  'checkout_orders_v2',
  'payments_payment_v2',
  'notifications_webhooks_v1',
  'reporting_transactions_v1',
] as const;
type SpecName = (typeof SPEC_NAMES)[number];

const EVENT_RESOURCES: [prefix: string, spec: SpecName, schema: string][] = [
  ['PAYMENT.CAPTURE.', 'payments_payment_v2', 'capture-2'],
  ['PAYMENT.AUTHORIZATION.', 'payments_payment_v2', 'authorization-2'],
  ['CHECKOUT.ORDER.', 'checkout_orders_v2', 'order'],
];

const readSpecFile = (file: string) => readFileSync(join(__dirname, 'spec', file));
const sha256 = (content: Buffer) => createHash('sha256').update(content).digest('hex');

export function snapshotMismatches(): string[] {
  const source = sourceSchema.parse(JSON.parse(readSpecFile('SOURCE.json').toString('utf8')));
  return Object.entries(source.files).flatMap(([file, expected]) =>
    sha256(readSpecFile(file)) === expected ? [] : [`${file} differs from SOURCE.json`],
  );
}

const loadSpec = (name: SpecName): Spec => specSchema.parse(JSON.parse(readSpecFile(`${name}.json`).toString('utf8')));
const specs: Record<SpecName, Spec> = {
  checkout_orders_v2: loadSpec('checkout_orders_v2'),
  payments_payment_v2: loadSpec('payments_payment_v2'),
  notifications_webhooks_v1: loadSpec('notifications_webhooks_v1'),
  reporting_transactions_v1: loadSpec('reporting_transactions_v1'),
};

const ajv = new Ajv({
  // Ajv does not know OpenAPI keywords (example, nullable, x-*)
  strict: false,
  // All violations of a response instead of only the first
  allErrors: true,
  // The spec uses PayPal-specific formats that Ajv does not know; they would warn on every compile
  logger: false,
  discriminator: true,
  // PayPal's patterns (e.g. email) are written for non-Unicode RegExp and become invalid with the u flag
  unicodeRegExp: false,
});
addFormats(ajv);
for (const name of SPEC_NAMES) {
  ajv.addSchema(specs[name], name);
}

const pointer = (...parts: string[]) =>
  parts.map((part) => `/${part.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
const errorsOf = (errors: ErrorObject[] | null | undefined) =>
  (errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message} [${error.schemaPath}]`);

function validate(ref: string, data: unknown): string[] {
  const check = ajv.getSchema(ref) ?? ajv.compile({ $ref: ref });
  return check(data) ? [] : errorsOf(check.errors);
}

function operationOf(method: string, path: string) {
  const pathname = path.split('?')[0] ?? path;
  for (const name of SPEC_NAMES) {
    for (const [template, operations] of Object.entries(specs[name].paths)) {
      const matches = new RegExp(`^${template.replaceAll(/\{[^}]+\}/g, '[^/]+')}$`).test(pathname);
      const operation = operations[method.toLowerCase()];
      if (matches && operation) {
        return { name, template, operation };
      }
    }
  }
  return undefined;
}

function eventResourceViolations(request: WebhookRequest): string[] {
  const event = request.webhook_event;
  // Events without a resource schema in the snapshot (e.g. CUSTOMER.DISPUTE.*, unknown types) stay with the event envelope
  const target = EVENT_RESOURCES.find(([prefix]) => event?.event_type?.startsWith(prefix));
  return target && event?.resource !== undefined
    ? validate(`${target[1]}#/components/schemas/${target[2]}`, event.resource)
    : [];
}

const webhookRequestViolations = (sent: unknown): string[] =>
  typeof sent === 'object' && !Array.isArray(sent) ? eventResourceViolations(webhookRequestSchema.parse(sent)) : [];

function requestViolations(operation: Operation, ref: string, template: string, body: string | undefined): string[] {
  if (body === undefined) {
    return operation.requestBody?.required ? ['request body is required'] : [];
  }
  if (!operation.requestBody?.content?.['application/json']?.schema) {
    return ['request body sent, but the operation has none'];
  }
  const sent: unknown = JSON.parse(body);
  return [
    ...validate(ref, sent),
    ...(template.endsWith('verify-webhook-signature') ? webhookRequestViolations(sent) : []),
  ];
}

function queryViolations(name: SpecName, operationAt: string, operation: Operation, path: string): string[] {
  const sent = new URLSearchParams(path.split('?')[1] ?? '');
  const declared = (operation.parameters ?? []).flatMap((parameter, index) => {
    const resolved = parameter.$ref
      ? specs[name].components['parameters']?.[parameter.$ref.split('/').pop() ?? '']
      : parameter;
    const at = parameter.$ref ? parameter.$ref.replace('#', '') : `${operationAt}/parameters/${index}`;
    return resolved?.in === 'query' && resolved.name
      ? [{ ...resolved, name: resolved.name, ref: `${name}#${at}/schema` }]
      : [];
  });
  const unknown = [...sent.keys()].filter((key) => !declared.some((parameter) => parameter.name === key));
  return [
    ...unknown.map((key) => `query parameter ${key} is not declared by the operation`),
    ...declared.flatMap((parameter) => {
      const value = sent.get(parameter.name);
      if (value === null) {
        return parameter.required ? [`query parameter ${parameter.name} is required`] : [];
      }
      return validate(parameter.ref, parameter.schema?.type === 'integer' ? Number(value) : value).map(
        (issue) => `query parameter ${parameter.name}: ${issue}`,
      );
    }),
  ];
}

export function specViolations({ method, path, body, status, reply }: Exchange): string[] {
  const found = operationOf(method, path);
  if (!found) {
    return [`${method} ${path}: no operation in the PayPal spec snapshot`];
  }
  const { name, template, operation } = found;
  const where = `${method} ${template}`;
  const operationAt = pointer('paths', template, method.toLowerCase());
  const requestIssues = [
    ...queryViolations(name, operationAt, operation, path),
    ...requestViolations(
      operation,
      `${name}#${operationAt}/requestBody/content/application~1json/schema`,
      template,
      body,
    ),
  ];
  const responseOf = (key: string) => {
    const entry = operation.responses[key];
    const [group = '', id = ''] = entry?.$ref?.replace('#/components/', '').split('/') ?? [];
    return entry?.$ref
      ? { at: `/components/${group}/${id}`, response: specs[name].components[group]?.[id] }
      : { at: `${operationAt}/responses/${key}`, response: entry };
  };
  // A status without its own schema falls back to the default error schema of the operation
  const responseAt = [String(status), 'default']
    .map(responseOf)
    .find(({ response }) => response?.content?.['application/json']?.schema);
  const undocumentedSuccess = status < 400 && operation.responses[String(status)] === undefined;
  const replyIssues = (() => {
    // An empty response body (e.g. a test with only status: 500) is not checked against the error schema
    if (reply === undefined) {
      return [];
    }
    if (!responseAt) {
      return [`status ${status} has no JSON response in the spec`];
    }
    return validate(`${name}#${responseAt.at}/content/application~1json/schema`, reply);
  })();
  return [
    ...requestIssues.map((issue) => `${where} request: ${issue}`),
    ...(undocumentedSuccess ? [`${where} response: success status ${status} is not documented`] : []),
    ...replyIssues.map((issue) => `${where} response ${status}: ${issue}`),
  ];
}
