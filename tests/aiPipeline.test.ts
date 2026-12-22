import { describe, expect, it, vi } from 'vitest';
import { validateSchemaModel } from '../src/model/schema';
import type { SchemaModel, SchemaPatch } from '../src/model/types';
import {
  buildEerPrompt,
  buildRelationalPrompt,
  buildRequirementsPrompt,
  buildSelfReviewPatch,
  convertEerToRelational,
  createHttpStageTransport,
  createPipelineClient,
  detectStageLanguage,
  eerDesignSchema,
  eerDesignToSchemaModel,
  explainRelationalConversion,
  localChatEdit,
  relationalDesignSchema,
  relationalDesignToSchemaModel,
  runLocalPipeline,
  selfReviewSchema,
  StageValidationError,
  userRequirementsSchema,
  type EerDesign,
  type StageTransport,
  type StageTransportRequest,
} from '../src/ai/pipeline';

const attr = (name: string, extra: Record<string, unknown> = {}) => ({
  name, dataType: 'VARCHAR', kind: 'simple', isKey: false, isUnique: false,
  isNullable: true, children: [], derivationFormula: '', enumValues: [], notes: '',
  ...extra,
});
const key = (name = 'id') => attr(name, { dataType: 'BIGINT', isKey: true, isUnique: true, isNullable: false });

const eerFixture: EerDesign = eerDesignSchema.parse({
  title: 'Shop',
  language: 'en',
  entities: [
    {
      name: 'Customer', kind: 'strong',
      attributes: [
        key(),
        attr('name', { kind: 'composite', isNullable: false, children: [attr('first_name'), attr('last_name')] }),
        attr('phones', { kind: 'multivalued' }),
        attr('total_spent', { kind: 'derived', dataType: 'DECIMAL', derivationFormula: 'SUM(orders.total)' }),
      ],
      notes: '',
    },
    { name: 'Order', kind: 'strong', attributes: [key(), attr('ordered_at', { dataType: 'TIMESTAMP', isNullable: false })], notes: '' },
    {
      name: 'OrderItem', kind: 'weak', ownerEntity: 'Order',
      attributes: [key('line_number'), attr('quantity', { dataType: 'INTEGER', isNullable: false })],
      notes: '',
    },
    { name: 'Product', kind: 'strong', attributes: [key(), attr('price', { dataType: 'DECIMAL', isNullable: false })], notes: '' },
    { name: 'Employee', kind: 'strong', attributes: [key(), attr('full_name', { isNullable: false })], notes: '' },
    { name: 'Staff', kind: 'strong', attributes: [key(), attr('salary', { dataType: 'DECIMAL' })], notes: '' },
    { name: 'Pharmacist', kind: 'strong', attributes: [key(), attr('license_number', { isNullable: false })], notes: '' },
  ],
  relationships: [
    {
      name: 'places',
      participants: [
        { entity: 'Customer', cardinality: '1', participation: 'partial', role: '' },
        { entity: 'Order', cardinality: '0..N', participation: 'total', role: '' },
      ],
      identifying: false, attributes: [], onDelete: 'NO ACTION', onUpdate: 'CASCADE', notes: '',
    },
    {
      name: 'contains',
      participants: [
        { entity: 'Order', cardinality: '1', participation: 'partial', role: '' },
        { entity: 'OrderItem', cardinality: '1..N', participation: 'total', role: '' },
      ],
      identifying: true, attributes: [], onDelete: 'CASCADE', onUpdate: 'CASCADE', notes: '',
    },
    {
      name: 'favorites',
      participants: [
        { entity: 'Customer', cardinality: 'M:N', participation: 'partial', role: '' },
        { entity: 'Product', cardinality: 'M:N', participation: 'partial', role: '' },
      ],
      identifying: false,
      attributes: [attr('added_at', { dataType: 'TIMESTAMP' })],
      onDelete: 'CASCADE', onUpdate: 'CASCADE', notes: '',
    },
    {
      name: 'manages',
      participants: [
        { entity: 'Employee', cardinality: '0..1', participation: 'partial', role: 'manager' },
        { entity: 'Employee', cardinality: '0..N', participation: 'partial', role: 'subordinate' },
      ],
      identifying: false, attributes: [], onDelete: 'SET NULL', onUpdate: 'CASCADE', notes: '',
    },
  ],
  specializations: [
    { parent: 'Staff', children: ['Pharmacist'], disjointness: 'disjoint', completeness: 'partial', notes: '' },
  ],
  designNotes: [],
  openQuestions: [],
});

const requirementsFixture = {
  title: 'Shop',
  problemStatement: 'Customers place orders for products.',
  language: 'en',
  suggestedEntities: [
    { name: 'Customer', description: 'Buyer', source: 'explicit' },
    { name: 'Order', description: 'Purchase', source: 'inferred' },
  ],
  operations: [{ name: 'Place order', description: '', entities: ['Customer', 'Order'] }],
  businessRules: [{ statement: 'An order belongs to exactly one customer', kind: 'constraint' }],
  clarifyingQuestions: [{ question: 'Guest checkout?', whyItMatters: 'Customer participation', options: ['Yes', 'No'] }],
  assumptions: [],
};

describe('stage schemas', () => {
  it('parses requirements and fills defaults', () => {
    const parsed = userRequirementsSchema.parse({
      title: 'X', problemStatement: 'Y', language: 'ar',
      suggestedEntities: [{ name: 'Customer', source: 'explicit' }],
    });
    expect(parsed.operations).toEqual([]);
    expect(parsed.suggestedEntities[0]?.description).toBe('');
  });

  it('rejects a weak entity without owner, unknown participants and derived without formula', () => {
    const weak = eerDesignSchema.safeParse({
      title: 'X', language: 'en',
      entities: [{ name: 'Line', kind: 'weak', attributes: [key('line_number')], notes: '' }],
    });
    expect(weak.success).toBe(false);
    if (!weak.success) expect(weak.error.issues.map((i) => i.message).join(' ')).toMatch(/ownerEntity/);

    const unknown = eerDesignSchema.safeParse({
      title: 'X', language: 'en',
      entities: [{ name: 'A', kind: 'strong', attributes: [key()], notes: '' }],
      relationships: [{
        name: 'links',
        participants: [
          { entity: 'A', cardinality: '1', participation: 'partial', role: '' },
          { entity: 'Ghost', cardinality: '0..N', participation: 'partial', role: '' },
        ],
        identifying: false, attributes: [], onDelete: 'NO ACTION', onUpdate: 'CASCADE', notes: '',
      }],
    });
    expect(unknown.success).toBe(false);

    const derived = eerDesignSchema.safeParse({
      title: 'X', language: 'en',
      entities: [{ name: 'A', kind: 'strong', attributes: [key(), attr('total', { kind: 'derived' })], notes: '' }],
    });
    expect(derived.success).toBe(false);
  });

  it('rejects relational designs with dangling FK references or PK mismatch', () => {
    const dangling = relationalDesignSchema.safeParse({
      title: 'X', language: 'en',
      tables: [{
        name: 'orders', source: 'Order', primaryKey: ['id'], decision: '',
        columns: [
          { name: 'id', isPrimaryKey: true, isNullable: false },
          { name: 'customer_id', isForeignKey: true, references: 'customers.id' },
        ],
      }],
    });
    expect(dangling.success).toBe(false);

    const mismatch = relationalDesignSchema.safeParse({
      title: 'X', language: 'en',
      tables: [{
        name: 'orders', source: 'Order', primaryKey: ['id', 'code'], decision: '',
        columns: [{ name: 'id', isPrimaryKey: true, isNullable: false }, { name: 'code' }],
      }],
    });
    expect(mismatch.success).toBe(false);
  });

  it('detects description language', () => {
    expect(detectStageLanguage('نظام إدارة صيدلية فيه فروع وعملاء وطلبات')).toBe('ar');
    expect(detectStageLanguage('A pharmacy system with branches and customers')).toBe('en');
  });
});

describe('prompts', () => {
  it('asks for JSON only, in the description language, with naming rules and an example', () => {
    const arabic = buildRequirementsPrompt('نظام صيدلية', 'ar');
    expect(arabic.system).toMatch(/Arabic/);
    expect(arabic.system).toMatch(/ONE JSON object only/);
    expect(arabic.system).toMatch(/PascalCase/);
    expect(arabic.user).toMatch(/Example of the expected shape/);
    expect(arabic.jsonSchema).toBeTypeOf('object');

    const eer = buildEerPrompt({ description: 'A shop' }, 'en');
    expect(eer.system).toMatch(/weak entities need a partial key/);

    const relational = buildRelationalPrompt(eerFixture, 'en');
    expect(relational.system).toMatch(/M:N -> junction table/);
    expect(relational.user).toContain('Customer');
  });

  it('embeds a usable JSON Schema (properties, required, enums, recursion guard)', () => {
    const prompt = buildEerPrompt({ description: 'A shop' }, 'en');
    const schema = prompt.jsonSchema as {
      type: string;
      required: string[];
      properties: Record<string, { items?: { properties?: Record<string, { enum?: string[] }> } }>;
    };
    expect(schema.type).toBe('object');
    expect(schema.required).toContain('entities');
    expect(schema.properties.entities?.items?.properties?.kind?.enum).toEqual(['strong', 'weak', 'associative']);
    expect(JSON.stringify(prompt.jsonSchema)).toMatch(/Recursive/);
  });
});

describe('deterministic conversion', () => {
  const relational = convertEerToRelational(eerFixture);
  const table = (name: string) => relational.tables.find((candidate) => candidate.name === name);

  it('produces a schema-valid relational design with explained decisions', () => {
    expect(relationalDesignSchema.safeParse(relational).success).toBe(true);
    const rules = new Set(relational.decisions.map((decision) => decision.rule));
    for (const rule of ['strong-entity', 'weak-entity', 'multivalued-attribute', 'composite-flatten', 'derived-virtual', 'many-to-many-junction', 'one-to-many-fk', 'recursive-fk', 'specialization-class-table']) {
      expect(rules.has(rule as never)).toBe(true);
    }
    expect(explainRelationalConversion(relational).length).toBe(relational.decisions.length);
  });

  it('flattens composite, virtualizes derived, splits multivalued', () => {
    const customers = table('customers')!;
    expect(customers.columns.map((column) => column.name)).toContain('name_first_name');
    const derived = customers.columns.find((column) => column.name === 'total_spent')!;
    expect(derived.storage).toBe('virtual');
    expect(customers.columns.some((column) => column.name === 'phones')).toBe(false);
    const phones = table('customer_phones')!;
    expect(phones.primaryKey).toEqual(['customer_id', 'phone']);
  });

  it('weak entity key = owner key + partial key; specialization PK is FK to parent', () => {
    const orderItems = table('order_items')!;
    expect(orderItems.primaryKey).toEqual(['line_number', 'order_id']);
    const ownerFk = orderItems.columns.find((column) => column.name === 'order_id')!;
    expect(ownerFk).toMatchObject({ isForeignKey: true, isPrimaryKey: true, references: 'orders.id' });

    const pharmacists = table('pharmacists')!;
    const pk = pharmacists.columns.find((column) => column.name === 'id')!;
    expect(pk).toMatchObject({ isPrimaryKey: true, isForeignKey: true, references: 'staff.id' });
  });

  it('M:N becomes a junction with relationship attributes; recursive FK uses the role', () => {
    const junction = relational.tables.find((candidate) => candidate.source === 'favorites')!;
    expect(junction.primaryKey.sort()).toEqual(['customer_id', 'product_id']);
    expect(junction.columns.map((column) => column.name)).toContain('added_at');

    const employees = table('employees')!;
    const managerFk = employees.columns.find((column) => column.isForeignKey)!;
    expect(managerFk.name).toBe('manager_id');
    expect(managerFk.references).toBe('employees.id');
    expect(managerFk.isNullable).toBe(true);
  });

  it('1:N foreign key is NOT NULL when participation is total', () => {
    const orders = table('orders')!;
    const customerFk = orders.columns.find((column) => column.name === 'customer_id')!;
    expect(customerFk.isNullable).toBe(false);
    expect(customerFk.references).toBe('customers.id');
  });

  it('converts to valid SchemaModels in both views', () => {
    const eerModel = eerDesignToSchemaModel(eerFixture);
    expect(validateSchemaModel(eerModel).success).toBe(true);
    expect(eerModel.entities.find((entity) => entity.name === 'Pharmacist')?.isSpecializationOf).toBeTruthy();

    const relationalModel = relationalDesignToSchemaModel(relational);
    expect(validateSchemaModel(relationalModel).success).toBe(true);
    const junction = relationalModel.entities.find((entity) => entity.name === 'favorites')!;
    expect(junction.kind).toBe('associative');
    for (const entity of relationalModel.entities) {
      for (const attribute of entity.attributes) {
        if (attribute.isFK) expect(attribute.foreignKeyRef).toBeTruthy();
      }
    }
  });
});

describe('self-review stage', () => {
  it('flags issues, attaches deterministic fixes and combines them into a patch', () => {
    const model = eerDesignToSchemaModel(eerFixture);
    const review = selfReviewSchema(model);
    const ruleIds = review.notes.map((note) => note.ruleId);
    expect(ruleIds).toContain('1nf-multivalued-attribute');
    expect(ruleIds).toContain('many-to-many-without-junction');
    expect(review.counts.fixable).toBeGreaterThanOrEqual(2);

    const { patch, model: fixed, appliedIssueIds } = buildSelfReviewPatch(model, review);
    expect(patch).toBeTruthy();
    expect(appliedIssueIds.length).toBeGreaterThanOrEqual(2);
    expect(validateSchemaModel(fixed).success).toBe(true);
    const secondReview = selfReviewSchema(fixed);
    expect(secondReview.notes.map((note) => note.ruleId)).not.toContain('1nf-multivalued-attribute');
  });
});

describe('AI client with mocked transport', () => {
  it('validates a fenced JSON answer and passes schema + privacy to the transport', async () => {
    const seen: StageTransportRequest[] = [];
    const transport: StageTransport = async (request) => {
      seen.push(request);
      return `\`\`\`json\n${JSON.stringify(requirementsFixture)}\n\`\`\``;
    };
    const client = createPipelineClient({ transport });
    const result = await client.analyzeRequirements('Customers place orders', { privacyAcknowledged: true });
    expect(result.title).toBe('Shop');
    expect(seen[0]?.stage).toBe('requirements');
    expect(seen[0]?.privacyAcknowledged).toBe(true);
    expect(seen[0]?.jsonSchema).toBeTypeOf('object');
  });

  it('retries once with a correction message, then succeeds', async () => {
    const requests: StageTransportRequest[] = [];
    const transport: StageTransport = async (request) => {
      requests.push(request);
      if (requests.length === 1) return { title: 'Broken' };
      return requirementsFixture;
    };
    const progress: string[] = [];
    const client = createPipelineClient({ transport });
    const result = await client.analyzeRequirements('Customers place orders', {
      privacyAcknowledged: true,
      onProgress: (stage, status) => progress.push(`${stage}:${status}`),
    });
    expect(result.suggestedEntities).toHaveLength(2);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.userPrompt).toMatch(/CORRECTION REQUIRED/);
    expect(requests[1]?.userPrompt).toMatch(/problemStatement/);
    expect(progress).toEqual(['requirements:started', 'requirements:retrying', 'requirements:done']);
  });

  it('gives up after one correction retry with StageValidationError', async () => {
    const transport = vi.fn(async () => 'not json at all');
    const client = createPipelineClient({ transport });
    await expect(client.analyzeRequirements('x', { privacyAcknowledged: true }))
      .rejects.toBeInstanceOf(StageValidationError);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('runs the full pipeline over mocked stages', async () => {
    const relational = convertEerToRelational(eerFixture);
    const transport: StageTransport = async (request) => {
      if (request.stage === 'requirements') return requirementsFixture;
      if (request.stage === 'eer') return eerFixture;
      if (request.stage === 'relational') return relational;
      if (request.stage === 'review-commentary') return { overallAssessment: 'Solid.', prioritizedNotes: [] };
      throw new Error(`unexpected stage ${request.stage}`);
    };
    const client = createPipelineClient({ transport });
    const run = await client.runPipeline('Customers place orders for products', {
      privacyAcknowledged: true,
      withCommentary: true,
    });
    expect(run.source).toBe('ai');
    expect(run.commentary?.overallAssessment).toBe('Solid.');
    expect(validateSchemaModel(run.eerModel).success).toBe(true);
    expect(validateSchemaModel(run.relationalModel).success).toBe(true);
    expect(run.review.summary).toBeTruthy();
  });

  it('falls back to the local pipeline when asked and the transport fails', async () => {
    const client = createPipelineClient({
      transport: async () => { throw new Error('worker down'); },
    });
    const run = await client.runPipeline('نظام إدارة صيدلية فيه فروع وعملاء وأدوية وطلبات', {
      privacyAcknowledged: true,
      fallbackToLocal: true,
    });
    expect(run.source).toBe('local');
    expect(run.diagnostics[0]).toMatch(/local pipeline used instead/);
    expect(run.relational.tables.length).toBeGreaterThan(3);
  });

  it('chat edit validates the patch and previews the applied model', async () => {
    const schema = eerDesignToSchemaModel(eerFixture);
    const patch: SchemaPatch = {
      id: 'p1', title: 'Add email', summary: '', ambiguities: [],
      operations: [{
        op: 'attribute.add', entityId: 'customer',
        attribute: {
          id: 'customer.email', name: 'email', dataType: 'VARCHAR',
          isPK: false, isFK: false, isUnique: true, isNullable: true, kind: 'simple', notes: '',
        },
      }],
    };
    const client = createPipelineClient({ editProposal: async () => patch });
    const result = await client.chatEdit('add email to customer', schema, { privacyAcknowledged: true });
    expect(result.source).toBe('ai');
    expect(result.model.entities.find((entity) => entity.id === 'customer')?.attributes.some((a) => a.name === 'email')).toBe(true);

    const broken = createPipelineClient({
      editProposal: async () => ({ ...patch, operations: [{ op: 'entity.delete', entityId: 'ghost' }] }),
    });
    await expect(broken.chatEdit('delete ghost', schema, { privacyAcknowledged: true }))
      .rejects.toBeInstanceOf(StageValidationError);
  });

  it('HTTP transport sends stored-config style headers and maps errors', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ result: requirementsFixture }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const transport = createHttpStageTransport({ fetchFn: fetchFn as never, apiKey: 'test-key', model: 'gemini-x' });
    const answer = await transport({
      stage: 'requirements', language: 'en', systemPrompt: 's', userPrompt: 'u',
      jsonSchema: {}, privacyAcknowledged: true,
    });
    expect(answer).toEqual(requirementsFixture);
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['X-Gemini-Api-Key']).toBe('test-key');
    expect(JSON.parse(init.body as string).stage).toBe('requirements');

    const failing = createHttpStageTransport({
      fetchFn: (async () => new Response(JSON.stringify({ error: 'RATE_LIMITED', message: 'slow down' }), { status: 429 })) as never,
    });
    await expect(failing({
      stage: 'eer', language: 'en', systemPrompt: 's', userPrompt: 'u', jsonSchema: {}, privacyAcknowledged: true,
    })).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
  });
});

describe('local pipeline (no AI)', () => {
  it('builds requirements, EER, relational design and review from Arabic text', () => {
    const run = runLocalPipeline('نظام إدارة صيدلية فيه فروع وموظفين وعملاء وأدوية ومخزون وطلبات بيع');
    expect(run.source).toBe('local');
    expect(run.language).toBe('ar');
    expect(run.requirements.suggestedEntities.length).toBeGreaterThan(3);
    expect(run.requirements.assumptions.join(' ')).toMatch(/محليًا/);
    expect(run.relational.tables.length).toBeGreaterThan(3);
    expect(run.relational.decisions.length).toBeGreaterThan(0);
    expect(validateSchemaModel(run.relationalModel).success).toBe(true);
    expect(run.review.counts.error).toBe(0);
  });

  it('handles structured English text with weak/multivalued/derived attributes', () => {
    const run = runLocalPipeline([
      '# Library',
      '## Member',
      '- id (primary key)',
      '- full_name',
      '- phones (multivalued)',
      '## Loan',
      '- loan_number (primary key)',
      '- due_date',
      '- fine (derived from overdue days)',
    ].join('\n'));
    expect(run.eer.entities.map((entity) => entity.name)).toContain('Member');
    const tables = run.relational.tables.map((table) => table.name);
    expect(tables).toContain('members');
    expect(tables.some((name) => name.includes('phone'))).toBe(true);
    const loans = run.relational.tables.find((table) => table.name === 'loans')!;
    expect(loans.columns.find((column) => column.name === 'fine')?.storage).toBe('virtual');
  });

  it('local chat edit covers add/rename/delete in English and Arabic, null otherwise', () => {
    const schema: SchemaModel = {
      version: 1, id: 's', name: 'S', relationships: [], specializations: [], subjectAreas: [], notes: [],
      entities: [{
        id: 'customer', name: 'Customer', kind: 'strong', notes: '',
        attributes: [{ id: 'customer.id', name: 'id', dataType: 'BIGINT', isPK: true, isFK: false, isUnique: true, isNullable: false, kind: 'simple', notes: '' }],
      }],
    };
    expect(localChatEdit('add entity Product', schema)?.operations[0]?.op).toBe('entity.add');
    expect(localChatEdit('أضف كيان منتج', schema)?.operations[0]?.op).toBe('entity.add');
    expect(localChatEdit('add attribute email to Customer', schema)?.operations[0]?.op).toBe('attribute.add');
    expect(localChatEdit('أضف خاصية email إلى Customer', schema)?.operations[0]?.op).toBe('attribute.add');
    expect(localChatEdit('rename entity Customer to Client', schema)?.operations[0]?.op).toBe('entity.update');
    expect(localChatEdit('احذف كيان Customer', schema)?.operations[0]?.op).toBe('entity.delete');
    expect(localChatEdit('make it more normalized please', schema)).toBeNull();
    expect(localChatEdit('add attribute email to Ghost', schema)).toBeNull();
  });
});
