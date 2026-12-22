import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownToLine,
  Check,
  ClipboardList,
  Database,
  FileArchive,
  LoaderCircle,
  MessageSquareText,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  Wand2,
  X,
} from 'lucide-react';
import type { SchemaModel, SchemaPatch } from '../model/types';
import type { UserRequirements } from '../ai/pipeline/types';
import type { SelfReviewResult } from '../ai/pipeline/review';
import './flow.css';

export type FlowMode = 'local' | 'ai';
export type FlowLocale = 'ar' | 'en';

const EXAMPLES: Array<{ ar: string; en: string; textAr: string; textEn: string }> = [
  {
    ar: 'متجر إلكتروني', en: 'Online store',
    textAr: 'متجر إلكتروني: عملاء يطلبون منتجات من تصنيفات مختلفة، كل طلب فيه بنود وكميات وأسعار، ومدفوعات وشحنات وعروض خصم وتقييمات للمنتجات.',
    textEn: 'Online store: customers order products from categories; each order has items with quantities and prices, plus payments, shipments, discount offers and product reviews.',
  },
  {
    ar: 'عيادة', en: 'Clinic',
    textAr: 'عيادة طبية: مرضى يحجزون مواعيد مع أطباء في تخصصات مختلفة، ولكل زيارة تشخيص ووصفة طبية وفواتير، مع غرف وموظفين استقبال.',
    textEn: 'Medical clinic: patients book appointments with doctors in different specialties; each visit has a diagnosis, prescription and invoices, with rooms and reception staff.',
  },
  {
    ar: 'مكتبة', en: 'Library',
    textAr: 'مكتبة: كتب لمؤلفين في تصنيفات، قراء يستعيرون نسخًا من الكتب بتاريخ إعارة وإرجاع وغرامات تأخير وحجوزات.',
    textEn: 'Library: books by authors in categories; readers borrow copies with loan and return dates, late fines and reservations.',
  },
  {
    ar: 'مطعم', en: 'Restaurant',
    textAr: 'مطعم: طاولات وحجوزات، قائمة أطباق ومكونات، طلبات من عملاء عبر نادلين، وفواتير ودفع وتوصيل للمنازل.',
    textEn: 'Restaurant: tables and reservations, a menu of dishes and ingredients, customer orders taken by waiters, bills, payments and home delivery.',
  },
  {
    ar: 'جامعة', en: 'University',
    textAr: 'جامعة: طلاب مسجلون في مقررات يدرّسها أساتذة في أقسام، مع درجات وحضور وفصول دراسية وقاعات.',
    textEn: 'University: students enrolled in courses taught by professors in departments, with grades, attendance, semesters and halls.',
  },
  {
    ar: 'صيدلية', en: 'Pharmacy',
    textAr: 'صيدلية لها فروع: أدوية بمخزون وتواريخ صلاحية، عملاء وطلبات بيع، موردون وفواتير شراء وصيادلة.',
    textEn: 'Pharmacy with branches: medicines with stock and expiry dates, customers and sales orders, suppliers, purchase invoices and pharmacists.',
  },
];

export function ModeControls({
  locale, mode, privacy, onModeChange, onPrivacyChange,
}: {
  locale: FlowLocale;
  mode: FlowMode;
  privacy: boolean;
  onModeChange: (mode: FlowMode) => void;
  onPrivacyChange: (value: boolean) => void;
}) {
  const ar = locale === 'ar';
  return (
    <div className="flow-mode-box">
      <div className="flow-mode-toggle" role="group" aria-label={ar ? 'طريقة التوليد' : 'Generation mode'}>
        <button type="button" className={mode === 'local' ? 'is-active' : ''} onClick={() => onModeChange('local')}>
          <Database size={14} /> {ar ? 'محلي — بدون مفتاح' : 'Local — no key needed'}
        </button>
        <button type="button" className={mode === 'ai' ? 'is-active' : ''} onClick={() => onModeChange('ai')}>
          <Sparkles size={14} /> {ar ? 'ذكاء اصطناعي (Gemini)' : 'AI (Gemini)'}
        </button>
      </div>
      {mode === 'ai' && (
        <label className="flow-privacy-check">
          <input type="checkbox" checked={privacy} onChange={(event) => onPrivacyChange(event.target.checked)} />
          <ShieldCheck size={15} />
          <span>
            {ar
              ? 'أوافق على إرسال الوصف/المخطط الحالي إلى Gemini لتحليله. لا يُرسل شيء قبل موافقتك، وكل تعديل مقترح يحتاج موافقتك قبل تطبيقه.'
              : 'I agree to send the description/current schema to Gemini for analysis. Nothing is sent before your consent, and every proposed change needs your approval before it is applied.'}
          </span>
        </label>
      )}
    </div>
  );
}

export function DescribeStep({
  locale, initialText, entityCount, busy, error, mode, privacy,
  onModeChange, onPrivacyChange, onAnalyze, onOpenDiagram, onOpenEditor, onOpenProjects,
}: {
  locale: FlowLocale;
  initialText: string;
  entityCount: number;
  busy: boolean;
  error: string | null;
  mode: FlowMode;
  privacy: boolean;
  onModeChange: (mode: FlowMode) => void;
  onPrivacyChange: (value: boolean) => void;
  onAnalyze: (description: string) => void;
  onOpenDiagram: () => void;
  onOpenEditor: () => void;
  onOpenProjects: () => void;
}) {
  const ar = locale === 'ar';
  const [text, setText] = useState(initialText);
  useEffect(() => { setText(initialText); }, [initialText]);
  const canRun = text.trim().length >= 8 && !busy && (mode === 'local' || privacy);
  return (
    <section className="flow-page" aria-label={ar ? 'وصف قاعدة البيانات' : 'Describe your database'}>
      <div className="flow-card flow-hero">
        <span className="flow-eyebrow">{ar ? 'ERDForge — صمّم قاعدة بياناتك بالوصف' : 'ERDForge — design a database by describing it'}</span>
        <h1>{ar ? 'اوصف قاعدة البيانات اللي عاوزها' : 'Describe the database you want'}</h1>
        <p className="flow-lede">
          {ar
            ? 'اكتب ببساطة النظام بيعمل إيه ومين بيستخدمه، وهنحوّله لمتطلبات واضحة ثم مخطط جداول وعلاقات، وفي الآخر حزمة كاملة جاهزة للتنزيل. تقدر ترجع لأي خطوة وتعدّل في أي وقت.'
            : 'Say in plain words what the system does and who uses it. We turn it into clear requirements, then a table/relationship diagram, then a complete downloadable package. You can jump back and edit any step.'}
        </p>
        <label className="flow-field">
          <span>{ar ? 'وصف النظام' : 'System description'}</span>
          <textarea
            data-testid="describe-input"
            value={text}
            rows={5}
            placeholder={ar
              ? 'مثال: متجر بيبيع منتجات لعملاء، كل طلب فيه منتجات وكميات، والدفع كاش أو كارت، وفيه شحن وتقييمات…'
              : 'Example: a shop selling products to customers; each order has products and quantities, payment by cash or card, shipping and reviews…'}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <div className="flow-examples" aria-label={ar ? 'أمثلة جاهزة' : 'Ready examples'}>
          <span>{ar ? 'جرّب مثالًا:' : 'Try an example:'}</span>
          {EXAMPLES.map((example) => (
            <button
              key={example.en}
              type="button"
              className="flow-chip"
              data-example={example.en}
              onClick={() => setText(ar ? example.textAr : example.textEn)}
            >
              {ar ? example.ar : example.en}
            </button>
          ))}
        </div>
        <ModeControls locale={locale} mode={mode} privacy={privacy} onModeChange={onModeChange} onPrivacyChange={onPrivacyChange} />
        {error && <div className="flow-error" role="alert">{error}</div>}
        <div className="flow-actions">
          <button type="button" className="primary-button flow-primary" disabled={!canRun} onClick={() => onAnalyze(text.trim())}>
            {busy ? <LoaderCircle size={16} className="spinning" /> : <ClipboardList size={16} />}
            <span>{busy ? (ar ? 'جارٍ التحليل…' : 'Analyzing…') : (ar ? 'حلّل المتطلبات' : 'Analyze requirements')}</span>
          </button>
          {mode === 'ai' && !privacy && (
            <small className="flow-hint">{ar ? 'فعّل موافقة الخصوصية أولًا، أو اختر الوضع المحلي.' : 'Enable the privacy consent first, or choose local mode.'}</small>
          )}
        </div>
        <div className="flow-secondary">
          {entityCount > 0 && (
            <button type="button" className="quiet-button" onClick={onOpenDiagram}>
              {ar ? `كمّل على المخطط الحالي (${entityCount} جدول)` : `Continue with current diagram (${entityCount} tables)`}
            </button>
          )}
          <button type="button" className="quiet-button" onClick={onOpenEditor}>
            {ar ? 'عندي SQL / JSON جاهز — افتح المحرر' : 'I have SQL / JSON — open the editor'}
          </button>
          <button type="button" className="quiet-button" onClick={onOpenProjects}>
            {ar ? 'مشاريعي المحفوظة' : 'My saved projects'}
          </button>
        </div>
      </div>
    </section>
  );
}

function linesToPairs(value: string): Array<{ name: string; rest: string }> {
  return value.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = line.split(/\s+[—–-]\s+|:\s+/);
    return { name: (match[0] ?? line).trim(), rest: match.slice(1).join(' — ').trim() };
  }).filter((pair) => pair.name);
}

export function RequirementsStep({
  locale, requirements, source, diagnostics, busy, error, mode, privacy,
  onModeChange, onPrivacyChange, onBack, onGenerate,
}: {
  locale: FlowLocale;
  requirements: UserRequirements;
  source: FlowMode;
  diagnostics: string[];
  busy: boolean;
  error: string | null;
  mode: FlowMode;
  privacy: boolean;
  onModeChange: (mode: FlowMode) => void;
  onPrivacyChange: (value: boolean) => void;
  onBack: () => void;
  onGenerate: (edited: UserRequirements, dirty: boolean) => void;
}) {
  const ar = locale === 'ar';
  const [title, setTitle] = useState(requirements.title);
  const [problem, setProblem] = useState(requirements.problemStatement);
  const [entities, setEntities] = useState('');
  const [operations, setOperations] = useState('');
  const [rules, setRules] = useState('');
  const [questions, setQuestions] = useState('');
  const [assumptions, setAssumptions] = useState('');

  useEffect(() => {
    setTitle(requirements.title);
    setProblem(requirements.problemStatement);
    setEntities(requirements.suggestedEntities.map((e) => (e.description ? `${e.name} — ${e.description}` : e.name)).join('\n'));
    setOperations(requirements.operations.map((o) => (o.description ? `${o.name} — ${o.description}` : o.name)).join('\n'));
    setRules(requirements.businessRules.map((r) => r.statement).join('\n'));
    setQuestions(requirements.clarifyingQuestions.map((q) => q.question).join('\n'));
    setAssumptions(requirements.assumptions.join('\n'));
  }, [requirements]);

  const buildEdited = (): { edited: UserRequirements; dirty: boolean } => {
    const entityPairs = linesToPairs(entities);
    const edited: UserRequirements = {
      title: title.trim() || requirements.title,
      problemStatement: problem.trim(),
      language: requirements.language,
      suggestedEntities: entityPairs.map((pair) => ({
        name: pair.name,
        description: pair.rest,
        source: requirements.suggestedEntities.find((e) => e.name.toLowerCase() === pair.name.toLowerCase())?.source ?? 'inferred',
      })),
      operations: linesToPairs(operations).map((pair) => ({
        name: pair.name,
        description: pair.rest,
        entities: requirements.operations.find((o) => o.name === pair.name)?.entities
          ?? entityPairs.map((e) => e.name).filter((name) => pair.rest.toLowerCase().includes(name.toLowerCase())),
      })),
      businessRules: rules.split('\n').map((line) => line.trim()).filter(Boolean).map((statement) => ({
        statement,
        kind: requirements.businessRules.find((r) => r.statement === statement)?.kind ?? 'other',
      })),
      clarifyingQuestions: questions.split('\n').map((line) => line.trim()).filter(Boolean).map((question) => {
        const existing = requirements.clarifyingQuestions.find((q) => q.question === question);
        return { question, whyItMatters: existing?.whyItMatters ?? '', options: existing?.options ?? [] };
      }),
      assumptions: assumptions.split('\n').map((line) => line.trim()).filter(Boolean),
    };
    return { edited, dirty: JSON.stringify(edited) !== JSON.stringify(requirements) };
  };

  const field = (label: string, value: string, set: (v: string) => void, rows: number, hint?: string) => (
    <label className="flow-field">
      <span>{label}</span>
      {hint && <small className="flow-hint">{hint}</small>}
      <textarea value={value} rows={rows} onChange={(event) => set(event.target.value)} />
    </label>
  );

  return (
    <section className="flow-page" aria-label={ar ? 'المتطلبات' : 'Requirements'}>
      <div className="flow-card">
        <span className="flow-eyebrow">
          {source === 'ai'
            ? (ar ? 'متطلبات مولّدة بالذكاء الاصطناعي — راجعها وعدّلها' : 'AI-generated requirements — review and edit')
            : (ar ? 'متطلبات مولّدة محليًا بدون مفتاح — راجعها وعدّلها' : 'Locally generated requirements, no key — review and edit')}
        </span>
        <h1>{ar ? 'المتطلبات قبل المخطط' : 'Requirements before the diagram'}</h1>
        <p className="flow-lede">
          {ar
            ? 'دي ترجمة وصفك لكيانات وعمليات وقواعد. عدّل أي سطر نصيًا، وبعدين ولّد المخطط (EER ثم جداول علاقية مع شرح قرارات التحويل والمراجعة الذاتية).'
            : 'This is your description translated into entities, operations and rules. Edit any line, then generate the diagram (EER, then relational tables with conversion rationale and self-review).'}
        </p>
        <div className="flow-grid-2">
          <label className="flow-field">
            <span>{ar ? 'عنوان النظام' : 'System title'}</span>
            <input value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          {field(ar ? 'بيان المشكلة' : 'Problem statement', problem, setProblem, 3)}
        </div>
        <div className="flow-grid-2">
          {field(ar ? `الكيانات المقترحة (${requirements.suggestedEntities.length})` : `Suggested entities (${requirements.suggestedEntities.length})`, entities, setEntities, 8, ar ? 'سطر لكل كيان: الاسم — وصف قصير' : 'One per line: Name — short description')}
          {field(ar ? 'العمليات المطلوبة' : 'Required operations', operations, setOperations, 8, ar ? 'سطر لكل عملية' : 'One operation per line')}
          {field(ar ? 'قواعد العمل' : 'Business rules', rules, setRules, 6)}
          {field(ar ? 'أسئلة توضيحية' : 'Clarifying questions', questions, setQuestions, 6, ar ? 'جاوب عليها بتعديل الوصف أو القواعد أعلاه' : 'Answer them by editing the description or rules above')}
        </div>
        {field(ar ? 'افتراضات' : 'Assumptions', assumptions, setAssumptions, 3)}
        {diagnostics.length > 0 && (
          <details className="flow-details">
            <summary>{ar ? `ملاحظات التحليل (${diagnostics.length})` : `Analysis notes (${diagnostics.length})`}</summary>
            <ul>{diagnostics.slice(0, 12).map((note, index) => <li key={index}>{note}</li>)}</ul>
          </details>
        )}
        <ModeControls locale={locale} mode={mode} privacy={privacy} onModeChange={onModeChange} onPrivacyChange={onPrivacyChange} />
        {error && <div className="flow-error" role="alert">{error}</div>}
        <div className="flow-actions">
          <button type="button" className="quiet-button" disabled={busy} onClick={onBack}>
            {ar ? 'ارجع للوصف' : 'Back to description'}
          </button>
          <button
            type="button"
            className="primary-button flow-primary"
            disabled={busy || (mode === 'ai' && !privacy) || !entities.trim()}
            onClick={() => { const { edited, dirty } = buildEdited(); onGenerate(edited, dirty); }}
          >
            {busy ? <LoaderCircle size={16} className="spinning" /> : <Wand2 size={16} />}
            <span>{busy ? (ar ? 'جارٍ توليد المخطط…' : 'Generating diagram…') : (ar ? 'ولّد المخطط' : 'Generate diagram')}</span>
          </button>
        </div>
      </div>
    </section>
  );
}

export function DiagramInfoPanel({
  locale, schema, decisions, review, mode, privacy, onModeChange, onPrivacyChange, onApplyPatch,
}: {
  locale: FlowLocale;
  schema: SchemaModel;
  decisions: string[];
  review: SelfReviewResult | null;
  mode: FlowMode;
  privacy: boolean;
  onModeChange: (mode: FlowMode) => void;
  onPrivacyChange: (value: boolean) => void;
  onApplyPatch: (patch: SchemaPatch) => void;
}) {
  const ar = locale === 'ar';
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ patch: SchemaPatch; source: string } | null>(null);

  const runChatEdit = async () => {
    const text = instruction.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      const pipeline = await import('../ai/pipeline');
      const localPatch = pipeline.localChatEdit(text, schema);
      if (localPatch) {
        setPending({ patch: localPatch, source: ar ? 'محلي' : 'local' });
        return;
      }
      if (mode !== 'ai' || !privacy) {
        setError(ar
          ? 'الأمر ده مش من الأوامر المحلية البسيطة (مثال: «أضف كيان عميل» أو «أضف خاصية email إلى Customer»). فعّل وضع الذكاء الاصطناعي وموافقة الخصوصية لطلبات أوسع.'
          : 'That is not a simple local command (try "add entity Customer" or "add attribute email to Customer"). Enable AI mode + privacy consent for broader requests.');
        return;
      }
      const client = pipeline.createPipelineClient();
      const result = await client.chatEdit(text, schema, { privacyAcknowledged: true, language: locale });
      setPending({ patch: result.patch, source: 'AI' });
    } catch (err) {
      setError(err instanceof Error ? err.message : (ar ? 'تعذّر تنفيذ طلب التعديل.' : 'The edit request failed.'));
    } finally {
      setBusy(false);
    }
  };

  const proposeReviewFixes = async () => {
    if (busy || !review) return;
    setBusy(true);
    setError(null);
    try {
      const pipeline = await import('../ai/pipeline');
      const result = pipeline.buildSelfReviewPatch(schema, review);
      if (!result.patch) {
        setError(ar ? 'لا توجد إصلاحات تلقائية جاهزة للمراجعة الحالية.' : 'No automatic fixes are ready for the current review.');
        return;
      }
      setPending({ patch: result.patch, source: ar ? 'مراجعة ذاتية' : 'self-review' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flow-diagram-info" aria-label={ar ? 'شرح التحويل والمراجعة والتعديل بالمحادثة' : 'Conversion rationale, review and chat edit'}>
      <div className="flow-diagram-info-main">
        {decisions.length > 0 && (
          <details className="flow-details">
            <summary>{ar ? `شرح قرارات التحويل إلى جداول (${decisions.length})` : `Relational conversion decisions (${decisions.length})`}</summary>
            <ul>{decisions.slice(0, 40).map((decision, index) => <li key={index}>{decision}</li>)}</ul>
          </details>
        )}
        {review && (
          <details className="flow-details">
            <summary>
              {ar
                ? `المراجعة الذاتية: ${review.counts.error} خطأ، ${review.counts.warning} تحذير، ${review.counts.info} ملاحظة`
                : `Self-review: ${review.counts.error} errors, ${review.counts.warning} warnings, ${review.counts.info} notes`}
            </summary>
            <p>{review.summary}</p>
            <ul>
              {review.notes.slice(0, 20).map((note) => (
                <li key={note.issueId}><strong>[{note.severity}] {note.title}</strong> — {note.explanation}</li>
              ))}
            </ul>
            {review.counts.fixable > 0 && (
              <button type="button" className="quiet-button" disabled={busy} onClick={() => void proposeReviewFixes()}>
                {ar ? `اقترح إصلاحات المراجعة (${review.counts.fixable}) للموافقة` : `Propose review fixes (${review.counts.fixable}) for approval`}
              </button>
            )}
          </details>
        )}
        <ModeControls locale={locale} mode={mode} privacy={privacy} onModeChange={onModeChange} onPrivacyChange={onPrivacyChange} />
      </div>
      <div className="flow-chat-box">
        <label className="flow-field">
          <span><MessageSquareText size={14} /> {ar ? 'عدّل بالمحادثة' : 'Edit by chat'}</span>
          <div className="flow-chat-row">
            <input
              data-testid="chat-edit-input"
              value={instruction}
              placeholder={ar ? 'مثال: أضف خاصية email إلى Customer' : 'Example: add attribute email to Customer'}
              onChange={(event) => setInstruction(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') void runChatEdit(); }}
            />
            <button type="button" className="primary-button" disabled={busy || !instruction.trim()} onClick={() => void runChatEdit()}>
              {busy ? <LoaderCircle size={15} className="spinning" /> : <Sparkles size={15} />}
              <span>{ar ? 'اقترح التعديل' : 'Propose edit'}</span>
            </button>
          </div>
        </label>
        {error && <div className="flow-error" role="alert">{error}</div>}
        {pending && (
          <div className="flow-pending-patch" role="group" aria-label={ar ? 'تعديل مقترح للموافقة' : 'Proposed edit awaiting approval'}>
            <strong>{pending.patch.title}</strong>
            <span>{pending.patch.summary}</span>
            <small>
              {ar
                ? `المصدر: ${pending.source} · ${pending.patch.operations.length} عملية — لن يُطبّق شيء قبل موافقتك.`
                : `Source: ${pending.source} · ${pending.patch.operations.length} operation(s) — nothing is applied before your approval.`}
            </small>
            {pending.patch.ambiguities.length > 0 && (
              <ul>{pending.patch.ambiguities.map((item, index) => <li key={index}>{item}</li>)}</ul>
            )}
            <div className="flow-actions">
              <button
                type="button"
                className="primary-button"
                onClick={() => { onApplyPatch(pending.patch); setPending(null); setInstruction(''); }}
              >
                <Check size={15} /> {ar ? 'وافق وطبّق' : 'Approve & apply'}
              </button>
              <button type="button" className="quiet-button" onClick={() => setPending(null)}>
                <X size={15} /> {ar ? 'ارفض' : 'Reject'}
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

interface ExportPreview {
  files: string[];
  dataTables: Array<{ name: string; columns: string[]; rows: Array<Record<string, unknown>>; total: number }>;
  views: Array<{ name: string; title: string; sql: string }>;
  queries: Array<{ title: string; category: string; sql: string; rowCount: number; columns: string[]; rows: Array<Record<string, unknown>> }>;
}

const PACKAGE_FILES = [
  'schema.sql', 'data.sql', 'views.sql', 'queries.sql', 'workbench.sql',
  'report.pdf', 'report.docx', 'diagram.png', 'README.md',
];

async function diagramPngBlob(schema: SchemaModel): Promise<Blob | undefined> {
  try {
    const { generateServerVectorSvg } = await import('../exporters/vectorDiagram');
    const rendered = generateServerVectorSvg({ schema, positions: {}, dark: false });
    const svgBlob = new Blob([rendered.svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = url;
      });
      const scale = Math.min(1.5, 2600 / Math.max(1, rendered.width));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(rendered.width * scale));
      canvas.height = Math.max(1, Math.round(rendered.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return svgBlob;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      return png ?? svgBlob;
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return undefined;
  }
}

export function ExportStep({
  locale, schema, onOpenDiagram, onOpenClassicExport,
}: {
  locale: FlowLocale;
  schema: SchemaModel;
  onOpenDiagram: () => void;
  onOpenClassicExport: () => void;
}) {
  const ar = locale === 'ar';
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [tab, setTab] = useState<'files' | 'data' | 'views' | 'queries'>('files');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [includeMwb, setIncludeMwb] = useState(false);

  const schemaKey = useMemo(() => JSON.stringify(schema), [schema]);
  useEffect(() => {
    let cancelled = false;
    if (schema.entities.length === 0) { setPreview(null); return; }
    void (async () => {
      try {
        const generators = await import('../generators');
        const data = generators.generateSampleData(schema);
        const views = generators.generateViews(schema);
        const queries = generators.generateQueries(schema, { data });
        const results = generators.executeQueries(queries, data);
        if (cancelled) return;
        setPreview({
          files: PACKAGE_FILES,
          dataTables: data.tables.map((table) => ({
            name: table.tableName,
            columns: table.columns,
            rows: table.rows.slice(0, 5) as Array<Record<string, unknown>>,
            total: table.rows.length,
          })),
          views: views.map((view) => ({ name: view.name, title: ar ? view.titleAr : view.titleEn, sql: view.sql })),
          queries: queries.map((query, index) => ({
            title: ar ? query.titleAr : query.titleEn,
            category: query.category,
            sql: query.sql,
            rowCount: results[index]?.rowCount ?? 0,
            columns: results[index]?.columns ?? [],
            rows: (results[index]?.rows ?? []).slice(0, 3) as Array<Record<string, unknown>>,
          })),
        });
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Preview failed.');
      }
    })();
    return () => { cancelled = true; };
    // schemaKey captures schema identity for preview regeneration.
  }, [schemaKey, ar]);

  const download = async (kind: 'zip' | 'workbench' | 'mwb') => {
    if (busy || schema.entities.length === 0) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const [generators, diagramModule] = await Promise.all([
        import('../generators'),
        import('../exporters/diagram'),
      ]);
      if (kind === 'workbench') {
        diagramModule.downloadBlob(
          new Blob([generators.generateWorkbenchSql(schema)], { type: 'application/sql;charset=utf-8' }),
          'workbench.sql',
        );
        setMessage(ar ? 'تم تنزيل workbench.sql — استورده في MySQL Workbench عبر Reverse Engineer.' : 'workbench.sql downloaded — import it in MySQL Workbench via Reverse Engineer.');
      } else if (kind === 'mwb') {
        diagramModule.downloadBlob(generators.generateExperimentalMwbBlob(schema), 'model-experimental.mwb');
        setMessage(ar ? 'تم تنزيل ملف .mwb التجريبي. إن رفضه Workbench، استخدم workbench.sql.' : 'Experimental .mwb downloaded. If Workbench rejects it, use workbench.sql.');
      } else {
        const blob = await diagramPngBlob(schema);
        const pkg = await generators.generateProjectPackage(schema, {
          ...(blob ? { diagramBlob: blob } : {}),
          includeExperimentalMwb: includeMwb,
        });
        diagramModule.downloadBlob(pkg.blob, pkg.fileName);
        setMessage(ar
          ? `تم تنزيل الحزمة الكاملة (${pkg.files.length} ملفًا): ${pkg.files.join('، ')}`
          : `Complete package downloaded (${pkg.files.length} files): ${pkg.files.join(', ')}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : (ar ? 'تعذّر التصدير.' : 'Export failed.'));
    } finally {
      setBusy(false);
    }
  };

  if (schema.entities.length === 0) {
    return (
      <section className="flow-page" aria-label={ar ? 'التصدير' : 'Export'}>
        <div className="flow-card">
          <h1>{ar ? 'لسه مفيش مخطط للتصدير' : 'No diagram to export yet'}</h1>
          <p className="flow-lede">{ar ? 'ولّد مخططًا من خطوة الوصف أولًا، وبعدين ارجع هنا لتنزيل الحزمة الكاملة.' : 'Generate a diagram from the describe step first, then come back for the complete package.'}</p>
          <button type="button" className="primary-button flow-primary" onClick={onOpenDiagram}>{ar ? 'افتح المخطط' : 'Open diagram'}</button>
        </div>
      </section>
    );
  }

  return (
    <section className="flow-page" aria-label={ar ? 'تصدير الحزمة الكاملة' : 'Export the complete package'}>
      <div className="flow-card">
        <span className="flow-eyebrow">{ar ? 'الخطوة الأخيرة' : 'Final step'}</span>
        <h1>{ar ? 'حزمة المشروع الكاملة' : 'The complete project package'}</h1>
        <p className="flow-lede">
          {ar
            ? 'ملف ZIP واحد فيه: إنشاء الجداول، بيانات تجريبية مترابطة، 3 عروض (views)، 20 استعلامًا مشروحًا ومنفّذًا محليًا، تقرير PDF وWord، صورة المخطط، وworkbench.sql الجاهز للاستيراد في MySQL Workbench.'
            : 'One ZIP with table DDL, consistent sample data, 3 views, 20 explained queries executed locally, PDF + Word reports, the diagram image, and workbench.sql ready for MySQL Workbench import.'}
        </p>
        <div className="flow-actions">
          <button type="button" className="primary-button flow-primary" disabled={busy} onClick={() => void download('zip')}>
            {busy ? <LoaderCircle size={16} className="spinning" /> : <FileArchive size={16} />}
            <span>{ar ? 'نزّل الحزمة ZIP' : 'Download ZIP package'}</span>
          </button>
          <button type="button" className="outline-button flow-outline" disabled={busy} onClick={() => void download('workbench')}>
            <ArrowDownToLine size={15} /> workbench.sql
          </button>
          <button type="button" className="quiet-button" onClick={onOpenClassicExport}>
            {ar ? 'تصديرات أخرى (PNG/PDF/SQL…)' : 'Other exports (PNG/PDF/SQL…)'}
          </button>
        </div>
        <div className="flow-mwb-box">
          <TriangleAlert size={16} />
          <div>
            <strong>{ar ? 'ملف .mwb تجريبي (اختياري ومنفصل)' : 'Experimental .mwb file (optional, separate)'}</strong>
            <p>
              {ar
                ? 'صيغة .mwb غير موثقة وحساسة لإصدار Workbench؛ قد يرفضها أو يطلب إصلاحها. الطريق الأساسي المضمون هو workbench.sql. جرّب .mwb فقط إن أردت ملف نموذج مباشرًا.'
                : 'The .mwb format is undocumented and version-sensitive; Workbench may reject or repair it. The reliable primary path is workbench.sql. Try .mwb only if you want a direct model file.'}
            </p>
            <label className="flow-privacy-check">
              <input type="checkbox" checked={includeMwb} onChange={(event) => setIncludeMwb(event.target.checked)} />
              <span>{ar ? 'ضمّن model-experimental.mwb داخل ZIP' : 'Include model-experimental.mwb in the ZIP'}</span>
            </label>
            <button type="button" className="quiet-button" disabled={busy} onClick={() => void download('mwb')}>
              {ar ? 'نزّل .mwb التجريبي وحده' : 'Download experimental .mwb alone'}
            </button>
          </div>
        </div>
        {message && <div className="flow-success" role="status"><Check size={15} /> {message}</div>}
        {error && <div className="flow-error" role="alert">{error}</div>}

        <div className="flow-tabs" role="tablist" aria-label={ar ? 'معاينة الحزمة' : 'Package preview'}>
          {([
            ['files', ar ? 'الملفات' : 'Files'],
            ['data', ar ? 'البيانات التجريبية' : 'Sample data'],
            ['views', ar ? 'العروض (3)' : 'Views (3)'],
            ['queries', ar ? 'الاستعلامات (20) ونتائجها' : 'Queries (20) & results'],
          ] as const).map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? 'is-active' : ''} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </div>

        {!preview && <div className="flow-hint" role="status">{ar ? 'جارٍ تجهيز المعاينة…' : 'Preparing preview…'}</div>}
        {preview && tab === 'files' && (
          <ul className="flow-file-list">
            {preview.files.map((file) => <li key={file}><code dir="ltr">{file}</code></li>)}
            {includeMwb && <li><code dir="ltr">model-experimental.mwb</code> <small>{ar ? '(تجريبي)' : '(experimental)'}</small></li>}
          </ul>
        )}
        {preview && tab === 'data' && (
          <div className="flow-preview-stack">
            {preview.dataTables.map((table) => (
              <details key={table.name} className="flow-details">
                <summary><code dir="ltr">{table.name}</code> — {table.total} {ar ? 'صفًا تجريبيًا' : 'sample rows'}</summary>
                <div className="flow-table-scroll">
                  <table className="flow-table">
                    <thead><tr>{table.columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
                    <tbody>
                      {table.rows.map((row, rowIndex) => (
                        <tr key={rowIndex}>{table.columns.map((column) => <td key={column}>{String(row[column] ?? '—')}</td>)}</tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            ))}
          </div>
        )}
        {preview && tab === 'views' && (
          <div className="flow-preview-stack">
            {preview.views.map((view) => (
              <details key={view.name} className="flow-details">
                <summary><code dir="ltr">{view.name}</code> — {view.title}</summary>
                <pre dir="ltr" className="flow-code">{view.sql}</pre>
              </details>
            ))}
          </div>
        )}
        {preview && tab === 'queries' && (
          <div className="flow-preview-stack">
            {preview.queries.map((query, index) => (
              <details key={index} className="flow-details">
                <summary>{index + 1}. {query.title} <small>({query.category} · {query.rowCount} {ar ? 'صفًا' : 'rows'})</small></summary>
                <pre dir="ltr" className="flow-code">{query.sql}</pre>
                {query.rows.length > 0 && (
                  <div className="flow-table-scroll">
                    <table className="flow-table">
                      <thead><tr>{query.columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
                      <tbody>
                        {query.rows.map((row, rowIndex) => (
                          <tr key={rowIndex}>{query.columns.map((column) => <td key={column}>{String(row[column] ?? '—')}</td>)}</tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </details>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
