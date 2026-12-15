import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ACTOR_ID = 'fDetHL1A99cMhd74T';
const API_URL = `https://api.apify.com/v2/acts/${ACTOR_ID}/run-sync-get-dataset-items?timeout=120`;
const ACTOR_STORE_URL = 'https://apify.com/h-autolab-aiventures/ats-jobs-hiring-signals-scraper';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');

const TARGETS = [
  'https://boards.greenhouse.io/figma',
  'https://jobs.ashbyhq.com/linear',
  'https://boards.greenhouse.io/stripe',
  'https://boards.greenhouse.io/anthropic',
  'https://boards.greenhouse.io/vercel',
  'https://boards.greenhouse.io/datadog',
  'https://jobs.ashbyhq.com/openai',
  'https://jobs.ashbyhq.com/ramp',
  'https://jobs.ashbyhq.com/perplexity',
  'https://jobs.lever.co/palantir',
];

function displayCompanyName(name) {
  const raw = String(name || 'Unknown').trim();
  if (raw.toLowerCase() === 'openai') return 'OpenAI';
  return raw;
}

function escapeCell(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatMoney(amount, currency) {
  if (typeof amount !== 'number' || Number.isNaN(amount) || amount <= 0) return null;
  const cur = (currency || 'USD').toUpperCase();
  const sym = cur === 'USD' ? '$' : cur === 'EUR' ? '€' : cur === 'GBP' ? '£' : `${cur} `;
  if (amount >= 1000) {
    return `${sym}${Math.round(amount / 1000)}K`;
  }
  return `${sym}${amount}`;
}

function aggregateCompanies(jobs) {
  const byCompany = new Map();

  for (const job of jobs) {
    const slug = String(job.companySlug || job.company || 'unknown').toLowerCase();
    const key = `${slug}::${job.ats || 'unknown'}`;
    if (!byCompany.has(key)) {
      byCompany.set(key, {
        company: displayCompanyName(job.company || job.companySlug || 'Unknown'),
        companySlug: job.companySlug || slug,
        ats: job.ats || 'unknown',
        jobs: [],
      });
    }
    byCompany.get(key).jobs.push(job);
  }

  const summaries = [];
  for (const entry of byCompany.values()) {
    const total = entry.jobs.length;
    const aiRoles = entry.jobs.filter((j) => j.isAiRole || (Array.isArray(j.aiTags) && j.aiTags.length > 0)).length;
    const remoteRoles = entry.jobs.filter((j) => j.workplaceType === 'remote').length;
    const remotePct = total > 0 ? Math.round((remoteRoles / total) * 100) : 0;

    // Top tech signals
    const signalCounts = new Map();
    for (const j of entry.jobs) {
      const combined = new Set([...(j.aiTags || []), ...(j.techStack || [])]);
      for (const sig of combined) {
        signalCounts.set(sig, (signalCounts.get(sig) || 0) + 1);
      }
    }
    const topTechSignals = [...signalCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([name, count]) => ({ name, count }));

    // Sample salary range (annual USD preferred, else first non-empty)
    const annualSalaries = entry.jobs.filter(
      (j) =>
        typeof j.salaryMin === 'number' &&
        j.salaryMin >= 40000 &&
        typeof j.salaryMax === 'number' &&
        j.salaryMax >= j.salaryMin,
    );
    let sampleSalaryRange = '—';
    if (annualSalaries.length > 0) {
      const minSal = Math.min(...annualSalaries.map((j) => j.salaryMin));
      const maxSal = Math.max(...annualSalaries.map((j) => j.salaryMax));
      const cur = annualSalaries[0].salaryCurrency || 'USD';
      sampleSalaryRange = `${formatMoney(minSal, cur)} – ${formatMoney(maxSal, cur)}`;
    } else {
      const firstRange = entry.jobs.find((j) => j.salaryRange && j.salaryRange.trim());
      if (firstRange) sampleSalaryRange = firstRange.salaryRange.trim();
    }

    summaries.push({
      company: entry.company,
      companySlug: entry.companySlug,
      ats: entry.ats,
      openRolesSampled: total,
      aiRoles,
      aiSharePct: total > 0 ? Math.round((aiRoles / total) * 100) : 0,
      remoteRoles,
      remotePct,
      topTechSignals,
      sampleSalaryRange,
    });
  }

  return summaries.sort((a, b) => b.openRolesSampled - a.openRolesSampled || b.aiRoles - a.aiRoles);
}

function selectSampleRoles(jobs) {
  const aiAndEng = jobs.filter(
    (j) =>
      j.isAiRole ||
      (Array.isArray(j.aiTags) && j.aiTags.length > 0) ||
      /engineer|ai|ml|research|architect|data|infra|platform/i.test(`${j.title || ''} ${j.department || ''}`),
  );
  const pool = aiAndEng.length >= 15 ? aiAndEng : jobs;

  // Pick up to 2-3 roles per company for diverse representation
  const byCompany = new Map();
  for (const job of pool) {
    const key = String(job.companySlug || job.company || 'other').toLowerCase();
    if (!byCompany.has(key)) byCompany.set(key, []);
    byCompany.get(key).push(job);
  }

  const picked = [];
  for (let round = 0; round < 3; round++) {
    for (const list of byCompany.values()) {
      // Sort roles with salary + AI tags first
      if (round === 0) {
        list.sort((a, b) => {
          const isEng = (j) => /engineer|scientist|researcher|architect|developer|ml|ai\b/i.test(j.title || '');
          const aScore = (isEng(a) ? 4 : 0) + (a.isAiRole ? 2 : 0) + (a.salaryRange ? 1 : 0);
          const bScore = (isEng(b) ? 4 : 0) + (b.isAiRole ? 2 : 0) + (b.salaryRange ? 1 : 0);
          return bScore - aScore;
        });
      }
      if (list[round]) picked.push(list[round]);
    }
  }

  return picked.slice(0, 24);
}

function renderReadme({ updatedAt, dateStr, companies, jobs }) {
  const totalRoles = jobs.length;
  const totalAiRoles = jobs.filter((j) => j.isAiRole || (Array.isArray(j.aiTags) && j.aiTags.length > 0)).length;
  const totalRemoteRoles = jobs.filter((j) => j.workplaceType === 'remote').length;
  const atsPlatforms = [...new Set(companies.map((c) => c.ats))].join(', ');

  const leaderboardRows = companies.map((c) => {
    const signals =
      c.topTechSignals.length > 0
        ? c.topTechSignals.map((s) => `\`${escapeCell(s.name)}\``).join(', ')
        : '—';
    return `| **${escapeCell(c.company)}** | \`${escapeCell(c.ats)}\` | ${c.openRolesSampled} | ${c.aiRoles} (${c.aiSharePct}%) | ${c.remotePct}% | ${signals} | ${escapeCell(c.sampleSalaryRange)} |`;
  });

  const leaderboardTable =
    leaderboardRows.length > 0
      ? [
          '| Company | ATS | Open Roles Sampled | AI Roles | Remote % | Top Tech Signals | Sample Salary Range |',
          '| :--- | :--- | ---: | ---: | ---: | :--- | :--- |',
          ...leaderboardRows,
        ].join('\n')
      : '_No active company boards returned jobs in this run._';

  const sampleRoles = selectSampleRoles(jobs);
  const roleRows = sampleRoles.map((j) => {
    const signals = [...new Set([...(j.aiTags || []), ...(j.techStack || [])])].slice(0, 3);
    const sigStr = signals.length > 0 ? signals.map((s) => `\`${escapeCell(s)}\``).join(', ') : '—';
    const applyLink = j.applyUrl || j.jobUrl;
    const applyMd = applyLink ? `[Apply](${applyLink})` : '—';
    return `| ${escapeCell(displayCompanyName(j.company))} | ${escapeCell(j.title)} | ${escapeCell(j.department)} | ${escapeCell(j.location)} | ${escapeCell(j.workplaceType)} | ${escapeCell(j.salaryRange)} | ${sigStr} | ${applyMd} |`;
  });

  const rolesTable =
    roleRows.length > 0
      ? [
          '| Company | Role | Department | Location | Workplace | Salary Range | Tech / AI Signals | Link |',
          '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :---: |',
          ...roleRows,
        ].join('\n')
      : '_No roles sampled in this run._';

  return `# AI & Tech Startups Hiring Velocity Index

[![Daily Hiring Index Update](https://github.com/h-autolab-aiventures/ai-startups-hiring-index/actions/workflows/daily-update.yml/badge.svg)](https://github.com/h-autolab-aiventures/ai-startups-hiring-index/actions/workflows/daily-update.yml)
[![Powered by Apify MCP](https://img.shields.io/badge/Powered%20by-Apify%20MCP-00C853)](${ACTOR_STORE_URL})

Daily auto-updated hiring velocity benchmark across leading tech & AI companies on **Greenhouse, Ashby, Lever, and Workable** — tracking open roles sampled, AI role density, remote %, disclosed salary bands, and extracted tech stack signals.

- **Last Updated (UTC):** \`${updatedAt}\`
- **Snapshot Date:** \`${dateStr}\`
- **Coverage:** **${companies.length}** live companies (${atsPlatforms}) · **${totalRoles}** open roles sampled · **${totalAiRoles}** AI roles · **${totalRemoteRoles}** remote roles
- **Raw JSON Feed:** [\`data/hiring-index.json\`](./data/hiring-index.json)

---

## AI & Tech Hiring Velocity Leaderboard

> Updated \`${updatedAt}\` · Up to 50 open roles sampled per company board via [\`scripts/update.mjs\`](./scripts/update.mjs).

${leaderboardTable}

---

## Sample Latest AI & Engineering Roles

> Showing ${sampleRoles.length} highlighted AI & engineering roles across tracked companies. See [\`data/hiring-index.json\`](./data/hiring-index.json) for all **${totalRoles}** normalized job records.

${rolesTable}

---

## Automate \`NEW_JOB\` / \`CLOSED_JOB\` Signals in Clay, n8n, or Apify MCP

This index updates daily at \`07:15 UTC\` via the **[ATS Jobs & Hiring Signals Scraper](${ACTOR_STORE_URL})** Actor on Apify.

Use the Actor directly for **custom target lists**, **keyword filters**, **salary extraction**, and stateful **\`NEW_JOB\` / \`EXISTING\` / \`CLOSED_JOB\`** hiring velocity alerts:

### 1. Clay.com / n8n HTTP Request (Stateful Delta Monitoring)

\`\`\`bash
curl -s -X POST "https://api.apify.com/v2/acts/${ACTOR_ID}/run-sync-get-dataset-items?timeout=120" \\
  -H "Authorization: Bearer $APIFY_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{
    "targets": [
      "https://boards.greenhouse.io/anthropic",
      "https://jobs.ashbyhq.com/linear",
      "https://boards.greenhouse.io/figma",
      "https://jobs.ashbyhq.com/ramp"
    ],
    "keywordFilter": "AI, Machine Learning, LLM, RevOps",
    "maxJobsPerCompany": 100,
    "deltaStoreKey": "outbound-ai-signals-v1"
  }'
\`\`\`

Filter the returned JSON in Clay or n8n where \`deltaStatus == "NEW_JOB"\` to trigger instant outbound or recruiting alerts when a target account opens a new AI or engineering role.

### 2. Connect via Apify MCP (\`mcp.apify.com\`)

Add this to \`claude_desktop_config.json\` or \`.cursor/mcp.json\`:

\`\`\`json
{
  "mcpServers": {
    "apify-ats-hiring-signals": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://mcp.apify.com/?actors=h-autolab-aiventures/ats-jobs-hiring-signals-scraper"
      ],
      "env": {
        "APIFY_TOKEN": "<YOUR_APIFY_TOKEN>"
      }
    }
  }
}
\`\`\`

---

Maintained automatically by [h-autolab-aiventures](https://github.com/h-autolab-aiventures) · Powered by [Apify](${ACTOR_STORE_URL}).
`;
}

async function main() {
  const token = process.env.APIFY_TOKEN?.trim();
  if (!token) {
    throw new Error('Missing APIFY_TOKEN environment variable.');
  }

  console.log(`Fetching ATS hiring signals for ${TARGETS.length} targets from Actor ${ACTOR_ID}...`);
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      targets: TARGETS,
      maxJobsPerCompany: 50,
    }),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`Apify API error HTTP ${res.status}: ${bodyText.slice(0, 400)}`);
  }

  const jobs = await res.json();
  if (!Array.isArray(jobs) || jobs.length === 0) {
    throw new Error('Apify Actor returned empty or non-array dataset.');
  }

  const companies = aggregateCompanies(jobs);
  const updatedAt = new Date().toISOString();
  const dateStr = updatedAt.slice(0, 10);

  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(
    path.join(DATA_DIR, 'hiring-index.json'),
    JSON.stringify(
      {
        updatedAt,
        date: dateStr,
        sourceActor: ACTOR_ID,
        actorUrl: ACTOR_STORE_URL,
        targetsCount: TARGETS.length,
        liveCompaniesCount: companies.length,
        totalJobsSampled: jobs.length,
        companies,
        jobs,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const readme = renderReadme({ updatedAt, dateStr, companies, jobs });
  await writeFile(path.join(ROOT_DIR, 'README.md'), readme, 'utf8');

  console.log(`Updated successfully: ${jobs.length} jobs across ${companies.length} live companies:`);
  for (const c of companies) {
    console.log(`  - ${c.company} (${c.ats}): ${c.openRolesSampled} roles, ${c.aiRoles} AI roles`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
