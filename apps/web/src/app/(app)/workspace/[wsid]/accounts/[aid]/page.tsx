import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { BandChip, Card, DerivedValue, EvidenceQuote, FamilyTag, ScoreBreakdown, StageBadge, VerdictBadge } from '@signal/ui';
import type { Band, Stage, Verdict } from '@signal/contracts';
import { atLeast, getOrgContext } from '@/lib/org';
import { createClient } from '@/lib/supabase/server';
import type { PeopleData, PersonRow } from '../../people/types';
import { FindPeople } from './find-people';
import { loadAccountTags } from '@/app/actions/tags';
import { AccountTags } from '../_table/account-tags';

export async function generateMetadata({ params }: { params: Promise<{ wsid: string; aid: string }> }): Promise<Metadata> {
  const { aid } = await params;
  const supabase = await createClient();
  if (!supabase) return { title: 'Account Info' };
  const { data } = await supabase.from('account').select('entity:entity_id ( display_name )').eq('id', aid).maybeSingle();
  const entity = Array.isArray(data?.entity) ? data?.entity[0] : data?.entity;
  const name = (entity as { display_name?: string } | null)?.display_name ?? 'Account';
  return { title: `${name} Info` };
}

type ClaimRow = {
  id: string;
  quote: string | null;
  observed_at: string;
  predicate: { key: string; label: string } | { key: string; label: string }[] | null;
  source: { id: string; url: string | null; source_type: string } | { id: string; url: string | null; source_type: string }[] | null;
};
const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

/** Relative age in plain words ("2 days ago"); the exact time is in the title attribute. */
function ago(iso: string | null | undefined, now: number): string {
  if (!iso) return 'unknown date';
  const days = Math.floor((now - new Date(iso).getTime()) / 864e5);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months < 12 ? `${months} month${months > 1 ? 's' : ''} ago` : `${Math.floor(months / 12)} year${months >= 24 ? 's' : ''} ago`;
}
function nowMs(): number {
  return Date.now();
}
const host = (url: string | null) => {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, '') : 'stored source';
  } catch {
    return 'stored source';
  }
};

/** Extract all claim UUIDs from AI-generated bullet text. */
function extractClaimIds(bullets: string[] | undefined): string[] {
  if (!bullets?.length) return [];
  const ids = new Set<string>();
  for (const b of bullets) {
    for (const m of b.matchAll(/\[CLAIM:([a-f0-9-]+)\]/gi)) ids.add(m[1]!);
  }
  return [...ids];
}

/** Render bullet text, replacing [CLAIM:uuid] markers with clickable source links. */
function BulletWithSources({ text, claimMap }: { text: string; claimMap: Map<string, { url: string | null; name: string }> }) {
  return (
    <>
      {text.split(/(\[CLAIM:[a-f0-9-]+\])/i).map((part, i) => {
        const m = part.match(/^\[CLAIM:([a-f0-9-]+)\]$/i);
        if (!m) return part;
        const info = claimMap.get(m[1]!);
        if (!info) return null;
        return info.url
          ? <a key={i} href={info.url} target="_blank" rel="noopener noreferrer" className="font-medium text-signal underline underline-offset-2">{info.name}</a>
          : <span key={i} className="font-medium text-ink">{info.name}</span>;
      })}
    </>
  );
}

/**
 * The account page: the evidence instrument. Verdict and score with their receipts, who to
 * contact, and the next step. Families: mint = judgement, grass = engagement, pool = research.
 */
export default async function AccountDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ wsid: string; aid: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const [{ wsid, aid }, sp] = await Promise.all([params, searchParams]);
  const tab = sp.tab === 'people' ? 'people' : 'overview';
  const supabase = await createClient();
  if (!supabase) return null;
  const ctx = await getOrgContext();
  const canEdit = atLeast(ctx?.workspaceRole, 'Editor');
  const now = nowMs();

  const { data: account } = await supabase
    .from('account')
    .select('id, stage, entity:entity_id(id, display_name)')
    .eq('id', aid)
    .eq('workspace_id', wsid)
    .maybeSingle();
  if (!account) notFound();
  const entity = one(account.entity as { id: string; display_name: string } | { id: string; display_name: string }[] | null);
  const entityId = entity?.id ?? null;

  const [{ data: scores }, { data: cards }, { data: research }, { data: contacts }, { data: stageEvents }, { data: activities }, { data: domains }, { data: countryRows }, { data: firmographicRows }] =
    await Promise.all([
      supabase.from('score').select('band, fit, evidence, scale, timing, priority, readiness, gates, computed_at, brief_version_id').eq('account_id', aid).order('computed_at', { ascending: false }).limit(1),
      supabase.from('account_card').select('content, computed_at').eq('account_id', aid).order('computed_at', { ascending: false }).limit(1),
      supabase.from('research_doc').select('id, version, published_at').eq('account_id', aid).order('published_at', { ascending: false }),
      supabase.from('contact_point').select('id, type, status, provider, person:entity_id(display_name)').eq('account_id', aid),
      supabase.from('account_stage_event').select('id, to_stage, occurred_at').eq('account_id', aid).order('occurred_at', { ascending: false }).limit(20),
      supabase.from('activity').select('id, kind, occurred_at, person:person_entity_id(display_name)').eq('account_id', aid).order('occurred_at', { ascending: false }).limit(20),
      entityId ? supabase.from('entity_alias').select('value_normalised').eq('entity_id', entityId).eq('alias_type', 'domain').limit(1) : Promise.resolve({ data: null }),
      entityId ? supabase.from('mention').select('raw_country').eq('entity_id', entityId).not('raw_country', 'is', null).neq('raw_country', '').order('created_at', { ascending: false }).limit(1) : Promise.resolve({ data: null }),
      supabase.from('account_firmographic').select('industry, sub_industry, size_band, employee_count, revenue_range, founded_year, hq_city, hq_state, hq_country, tech_stack, enriched_at, source').eq('account_id', aid).maybeSingle(),
    ]);

  const score = scores?.[0] ?? null;
  const briefVersionId = (score?.brief_version_id as string | null) ?? null;

  // Filter verdict by the same brief version as the score so this page agrees with the accounts list.
  const { data: verdicts } = entityId
    ? briefVersionId
      ? await supabase.from('verdict').select('value, claim_ids, computed_at, inputs, brief_version:brief_version_id(version)').eq('entity_id', entityId).eq('brief_version_id', briefVersionId).order('computed_at', { ascending: false }).limit(1)
      : await supabase.from('verdict').select('value, claim_ids, computed_at, inputs, brief_version:brief_version_id(version)').eq('entity_id', entityId).order('computed_at', { ascending: false }).limit(1)
    : { data: null };

  const verdict = verdicts?.[0] ?? null;
  const card = (cards?.[0]?.content ?? null) as { bullets?: string[]; next_step?: string } | null;
  const verdictClaimIds = (verdict?.claim_ids as string[] | null) ?? [];
  const bulletClaimIds = extractClaimIds(card?.bullets);
  const allClaimIds = [...new Set([...verdictClaimIds, ...bulletClaimIds])];
  const { data: claimRows } = allClaimIds.length
    ? await supabase
        .from('claim')
        .select('id, quote, observed_at, predicate:predicate_id(key, label), source:source_record_id(id, url, source_type)')
        .in('id', allClaimIds)
        .order('observed_at', { ascending: false })
    : { data: [] };
  // Deduplicate by (quote, source URL) — the same document can be ingested more than once,
  // producing separate claim rows with identical content.
  const seen = new Set<string>();
  const claims = ((claimRows ?? []) as ClaimRow[]).filter((c) => {
    const src = one(c.source);
    const key = `${c.quote ?? ''}::${src?.url ?? src?.source_type ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const claimMap = new Map(
    claims.map((c) => {
      const src = one(c.source);
      return [c.id, { url: src?.url ?? null, name: host(src?.url ?? null) }];
    })
  );
  const version = one(verdict?.brief_version as { version: number } | { version: number }[] | null)?.version;
  const domain = domains?.[0]?.value_normalised as string | undefined;
  const country = countryRows?.[0]?.raw_country as string | undefined;
  const firmographic = firmographicRows ?? null;
  const accountTags = (await loadAccountTags(wsid)).filter((t) => t.account_id === aid).map((t) => ({ id: t.tag_id, name: t.tag_name, colour: '#6b7280' }));

  const timeline = [
    ...(stageEvents ?? []).map((e) => ({ id: `s${e.id}`, at: e.occurred_at as string, text: `Stage moved to ${e.to_stage}` })),
    ...(activities ?? []).map((a) => {
      const person = one(a.person as { display_name: string } | { display_name: string }[] | null)?.display_name;
      return { id: `a${a.id}`, at: a.occurred_at as string, text: `${String(a.kind).replace(/_/g, ' ')}${person ? ` · ${person}` : ''}` };
    }),
  ].sort((x, y) => (x.at < y.at ? 1 : -1));

  return (
    <>
      <div className="flex flex-col gap-3">
        <Link href={`/workspace/${wsid}/accounts`} className="text-[13px] text-ink-muted">‹ Accounts</Link>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-2">
            <h1 className="si-h1">{entity?.display_name ?? 'Unknown company'}</h1>
            {(domain || country) ? (
              <div className="flex flex-wrap items-center gap-3">
                {domain ? <span className="si-meta">{domain}</span> : null}
                {country ? <span className="si-meta">{country}</span> : null}
              </div>
            ) : null}
            <div className="mt-1 flex flex-wrap items-center gap-3">
              {verdict ? <VerdictBadge verdict={verdict.value as Verdict} /> : <span className="si-meta">no verdict yet</span>}
              {score ? <BandChip band={score.band as Band} /> : null}
              <StageBadge stage={account.stage as Stage} />
            </div>
            {accountTags.length ? (
              <div className="mt-2">
                <AccountTags ws={wsid} entityId={entityId ?? ''} tags={accountTags} />
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <nav className="si-tabs" aria-label="Account sections">
        <Link
          href={`/workspace/${wsid}/accounts/${aid}`}
          aria-current={tab === 'overview' ? 'page' : undefined}
          className="si-tab"
        >
          Overview
        </Link>
        <Link
          href={`/workspace/${wsid}/accounts/${aid}?tab=people`}
          aria-current={tab === 'people' ? 'page' : undefined}
          className="si-tab"
        >
          People
        </Link>
      </nav>

      {tab === 'people' ? (
        <AccountPeople ws={wsid} aid={aid} canEdit={canEdit} />
      ) : (
        <div className="si-cols">
          <div className="flex min-w-0 flex-col gap-6">
          <Card family="mint" kind="feature" aria-labelledby="why-h" className="min-h-[260px]">
            <FamilyTag family="mint">Judgement · why now</FamilyTag>
            <h2 id="why-h" className="si-h3">Why this account, now</h2>
            {card?.bullets?.length ? (
              <ul className="m-0 flex max-w-[80ch] flex-col gap-1.5 pl-5 text-[14px] leading-[1.6]">
                {card.bullets.map((b, i) => <li key={i}><BulletWithSources text={b} claimMap={claimMap} /></li>)}
              </ul>
            ) : (
              <p className="m-0">The account summary is written once the account has a verdict and a score.</p>
            )}
            <div className="flex-1" />
            {verdict ? (
              <div>
                <DerivedValue
                  label="Verdict"
                  versions={version ? `brief v${version}` : undefined}
                  explanation={`Rests on ${verdictClaimIds.length} claim${verdictClaimIds.length === 1 ? '' : 's'}. Each quote below is the exact text the verdict uses.`}
                >
                  {verdict.value} · {verdictClaimIds.length} claim{verdictClaimIds.length === 1 ? '' : 's'}
                </DerivedValue>
              </div>
            ) : null}
          </Card>

          <section aria-labelledby="ev-h" className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <FamilyTag family="mint">Evidence</FamilyTag>
              <h2 id="ev-h" className="si-h2">{claims.length ? `${claims.length} claim${claims.length === 1 ? '' : 's'}, newest ${ago(claims[0]?.observed_at, now)}` : 'No claims yet'}</h2>
            </div>
            {claims.length ? (
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,420px),1fr))] gap-4">
                {claims.map((c) => {
                  const pred = one(c.predicate);
                  const src = one(c.source);
                  return (
                    <EvidenceQuote
                      key={c.id}
                      claim={pred?.label ?? pred?.key}
                      sourceType={(src?.source_type ?? 'source').replace(/_/g, ' ')}
                      sourceName={host(src?.url ?? null)}
                      sourceHref={src?.url ?? undefined}
                      observed={ago(c.observed_at, now)}
                    >
                      {c.quote ? <mark>{c.quote}</mark> : 'No quote: structured source'}
                    </EvidenceQuote>
                  );
                })}
              </div>
            ) : (
              <p className="m-0 text-ink-muted">Claims appear as radars find pages about this company.</p>
            )}
          </section>

          <Card className="si-flush" aria-labelledby="act-h">
            <h2 id="act-h" className="si-h2 px-6 pt-6 pb-2">Activity</h2>
            {timeline.length ? (
              <ul className="m-0 list-none p-0">
                {timeline.map((t) => (
                  <li key={t.id} className="grid grid-cols-[120px_minmax(0,1fr)] gap-3 border-t border-line px-6 py-3">
                    <span className="si-meta" title={new Date(t.at).toLocaleString()}>{ago(t.at, now)}</span>
                    <span>{t.text}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="m-0 px-6 pb-6 text-ink-muted">No activity yet.</p>
            )}
          </Card>
        </div>

        <aside className="flex flex-col gap-4" aria-label="Next step, score and people">
          <Card family="grass" kind="feature" aria-labelledby="next-h" className="min-h-[220px] p-7">
            <FamilyTag family="grass">Engagement · next step</FamilyTag>
            <p id="next-h" className="m-0 text-[14px] font-medium text-ink leading-[1.6]">{card?.next_step ?? 'No next step yet'}</p>
            <p className="m-0 text-[14px]">
              {card?.next_step ? 'Suggested from the evidence and the account’s stage.' : 'A next step is suggested once the account is scored.'}
            </p>
          </Card>

          <div className="flex flex-col gap-2">
            <FamilyTag family="mint">Judgement · score</FamilyTag>
            {score ? (
              <ScoreBreakdown
                priority={Number(score.priority)}
                band={score.band as Band}
                dimensions={[
                  { name: 'Fit', value: Number(score.fit) },
                  { name: 'Evidence', value: Number(score.evidence) },
                  { name: 'Scale', value: Number(score.scale) },
                  { name: 'Timing', value: Number(score.timing) },
                ]}
                readiness={Number(score.readiness)}
                gates={score.gates ? (score.gates as { reason: string }[]).map((g) => ({ name: g.reason, hit: true })) : undefined}
              />
            ) : (
              <Card><span className="text-ink-muted">Not scored yet.</span></Card>
            )}
          </div>

          {firmographic ? (
            <Card aria-labelledby="firmo-h">
              <h2 id="firmo-h" className="si-h2">Company profile</h2>
              <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-3">
                {firmographic.industry ? (
                  <div className="col-span-2 flex flex-col gap-0.5">
                    <dt className="si-label">Industry</dt>
                    <dd className="m-0 font-medium text-ink">
                      {firmographic.industry}{firmographic.sub_industry ? ` · ${firmographic.sub_industry}` : ''}
                    </dd>
                  </div>
                ) : null}
                {firmographic.size_band ? (
                  <div className="flex flex-col gap-0.5">
                    <dt className="si-label">Size</dt>
                    <dd className="m-0 font-medium text-ink">{firmographic.size_band}</dd>
                  </div>
                ) : null}
                {firmographic.employee_count ? (
                  <div className="flex flex-col gap-0.5">
                    <dt className="si-label">Employees</dt>
                    <dd className="m-0 font-medium text-ink">{firmographic.employee_count.toLocaleString()}</dd>
                  </div>
                ) : null}
                {firmographic.revenue_range ? (
                  <div className="flex flex-col gap-0.5">
                    <dt className="si-label">Revenue</dt>
                    <dd className="m-0 font-medium text-ink">{firmographic.revenue_range}</dd>
                  </div>
                ) : null}
                {firmographic.founded_year ? (
                  <div className="flex flex-col gap-0.5">
                    <dt className="si-label">Founded</dt>
                    <dd className="m-0 font-medium text-ink">{firmographic.founded_year}</dd>
                  </div>
                ) : null}
                {(firmographic.hq_city || firmographic.hq_state || firmographic.hq_country) ? (
                  <div className="col-span-2 flex flex-col gap-0.5">
                    <dt className="si-label">Headquarters</dt>
                    <dd className="m-0 font-medium text-ink">
                      {[firmographic.hq_city, firmographic.hq_state, firmographic.hq_country].filter(Boolean).join(', ')}
                    </dd>
                  </div>
                ) : null}
                {(firmographic.tech_stack as string[]).length > 0 ? (
                  <div className="col-span-2 flex flex-col gap-1">
                    <dt className="si-label">Tech stack</dt>
                    <dd className="m-0 flex flex-wrap gap-1.5">
                      {(firmographic.tech_stack as string[]).map((t) => (
                        <span key={t} className="si-chip">{t}</span>
                      ))}
                    </dd>
                  </div>
                ) : null}
              </dl>
              <span className="si-meta">Enriched {ago(firmographic.enriched_at as string, now)} · {String(firmographic.source).replace(/_/g, ' ')}</span>
            </Card>
          ) : null}

          <Card family="grass" aria-labelledby="people-h">
            <FamilyTag family="grass">Engagement · people</FamilyTag>
            <h2 id="people-h" className="si-h2">{contacts?.length ? `${contacts.length} contact point${contacts.length === 1 ? '' : 's'}` : 'No contacts yet'}</h2>
            {(contacts ?? []).map((c) => {
              const person = one(c.person as { display_name: string } | { display_name: string }[] | null)?.display_name;
              const ok = c.status === 'valid';
              return (
                <div key={c.id} className="flex flex-col">
                  <span className="font-medium text-ink">{person ?? 'Unknown person'}</span>
                  <span className={ok ? 'text-[13px] font-medium text-positive' : 'text-[13px] text-ink-muted'}>
                    {ok ? '✓' : '○'} {c.type} {String(c.status).replace(/_/g, ' ')}{c.provider ? ` · ${c.provider}` : ''}
                  </span>
                </div>
              );
            })}
            {!contacts?.length ? <p className="m-0 text-[13px]">Contacts are found automatically for High-band accounts.</p> : null}
          </Card>

          {research?.length ? (
            <Card family="pool" aria-labelledby="research-h">
              <FamilyTag family="pool">Research</FamilyTag>
              <h2 id="research-h" className="si-h2">Research documents</h2>
              {research.map((r) => (
                <span key={r.id} className="si-meta">v{r.version} · {ago(r.published_at as string, now)}</span>
              ))}
            </Card>
          ) : null}
        </aside>
        </div>
      )}
    </>
  );
}

/** The account's people: those linked by a works_at relationship, plus a costed Find action. */
async function AccountPeople({ ws, aid, canEdit }: { ws: string; aid: string; canEdit: boolean }) {
  const supabase = await createClient();
  if (!supabase) return null;
  const res = await supabase.rpc('account_table', {
    p_ws: ws,
    p_brief: null,
    p_filter: {},
    p_sort: [],
    p_columns: null,
    p_limit: 200,
    p_offset: 0,
    p_entity_type: 'person',
  });
  const people = ((res.data as PeopleData | null)?.rows ?? []).filter((r: PersonRow) => r.account_id === aid);

  return (
    <section aria-label="People at this account" className="flex flex-col gap-4" data-account-people="">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="si-h2">
          {people.length ? `${people.length} ${people.length === 1 ? 'person' : 'people'} at this account` : 'No people yet'}
        </h2>
        {canEdit ? <FindPeople ws={ws} account={aid} /> : null}
      </div>
      {res.error ? (
        <p role="alert" className="m-0 text-[13px] text-danger">
          People could not be loaded: {res.error.message}
        </p>
      ) : people.length ? (
        <div className="si-table-box rounded-md border border-line bg-surface">
          <table className="si-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Role</th>
                <th scope="col">Work email</th>
                <th scope="col">Location flag</th>
              </tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.entity_id} data-row={p.name}>
                  <td className="font-medium text-ink">{p.name}</td>
                  <td>{p.title ?? '—'}</td>
                  <td>{p.work_email ?? '—'}</td>
                  <td>{p.location_mismatch ? 'Possibly a different office' : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="m-0 text-[13px] text-ink-muted">Find people to see who works at this account.</p>
      )}
    </section>
  );
}
