require('dotenv').config();
const express = require('express');
const fetch = require('node-fetch');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const JIRA_HOST = 'https://1uphealth.atlassian.net';

if (!process.env.JIRA_EMAIL || !process.env.JIRA_API_TOKEN) {
  console.error('Missing JIRA_EMAIL or JIRA_API_TOKEN in .env');
  process.exit(1);
}

const AUTH = Buffer.from(
  `${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`
).toString('base64');

const TEAM_MAP = { EM: 'Emerald', UI: 'Core UI', CA: 'Core API', DNA: 'Core Data', P2P: 'P2P' };

// ── Assignment store ──────────────────────────────────────────────────────────
// Abstracts where release assignments are persisted.
// To add Jira write-back: replace get() and set() with calls to the Jira API
// (e.g. update the Deployment Train custom field via PATCH /rest/api/3/issue/:key).
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Required for Railway / Render hosted Postgres
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

async function initDb() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS assignments (
      epic_key TEXT PRIMARY KEY,
      train    TEXT NOT NULL
    )
  `);
}

const assignmentStore = {
  async get() {
    const { rows } = await db.query('SELECT epic_key, train FROM assignments');
    return Object.fromEntries(rows.map(r => [r.epic_key, r.train]));
  },
  async set(epicKey, train) {
    if (train) {
      await db.query(
        `INSERT INTO assignments (epic_key, train) VALUES ($1, $2)
         ON CONFLICT (epic_key) DO UPDATE SET train = $2`,
        [epicKey, train]
      );
    } else {
      await db.query('DELETE FROM assignments WHERE epic_key = $1', [epicKey]);
    }
  },
};

function getTeam(key) {
  const prefix = key.split('-')[0];
  return TEAM_MAP[prefix] || prefix;
}

// Map Jira status → display label used in the frontend
function epicDisplayStatus(statusName) {
  const s = statusName.toLowerCase();
  if (s.includes('done') || s.includes('closed') || s.includes('resolved')) return 'Done';
  if (s.includes('test') || s.includes('review') || s.includes('qa')) return 'Core Dev Testing';
  if (s.includes('progress') || s.includes('development') || s.includes('dev')) return 'In Development';
  return 'To Do';
}

// Map child-issue status → done / in-progress / to-do bucket
function bucketStatus(statusName) {
  const s = statusName.toLowerCase();
  if (s.includes('done') || s.includes('closed') || s.includes('resolved') || s.includes('complete')) return 'dn';
  if (s.includes('progress') || s.includes('development') || s.includes('review') || s.includes('test')) return 'ip';
  return 'td';
}

async function jiraSearch(jql, fields, startAt = 0, maxResults = 100) {
  const params = new URLSearchParams({ jql, fields: fields.join(','), startAt, maxResults });
  const res = await fetch(`${JIRA_HOST}/rest/api/3/search/jql?${params}`, {
    headers: { Authorization: `Basic ${AUTH}`, Accept: 'application/json' },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Jira ${res.status}: ${body}`);
  }
  return res.json();
}

// Paginate through all results for a JQL query
async function fetchAll(jql, fields) {
  const first = await jiraSearch(jql, fields, 0, 100);
  const issues = [...first.issues];
  const pages = [];
  for (let start = 100; start < first.total; start += 100) {
    pages.push(jiraSearch(jql, fields, start, 100));
  }
  const rest = await Promise.all(pages);
  for (const page of rest) issues.push(...page.issues);
  return issues;
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/assignments', async (req, res) => {
  res.json(await assignmentStore.get());
});

app.post('/api/assignments/:key', async (req, res) => {
  try {
    await assignmentStore.set(req.params.key, req.body.train || null);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/epics', async (req, res) => {
  try {
    // Step 1: fetch epics
    const epicIssues = await fetchAll(
      'labels = "emerald-q2" AND issuetype = Epic ORDER BY key ASC',
      ['summary', 'status', 'duedate']
    );

    if (!epicIssues.length) {
      return res.json({ epics: [], orphanedTickets: [], updatedAt: new Date().toISOString() });
    }

    const epicKeySet = new Set(epicIssues.map(e => e.key));
    const keys = [...epicKeySet].join(',');

    // Step 2: run three queries in parallel:
    //   a) children of emerald-q2 epics via next-gen parent field
    //   b) children of emerald-q2 epics via classic Epic Link field
    //   c) all non-epic tickets with the emerald-q2 label (for orphan detection)
    const [nextGen, classic, labeledTickets] = await Promise.all([
      fetchAll(`parent in (${keys})`, ['status', 'parent']).catch(() => []),
      fetchAll(`"Epic Link" in (${keys})`, ['status', 'customfield_10014']).catch(() => []),
      fetchAll(
        'labels = "emerald-q2" AND issuetype != Epic ORDER BY key ASC',
        ['summary', 'status', 'duedate', 'parent', 'customfield_10014']
      ).catch(() => []),
    ]);

    // Merge and deduplicate epic children
    const seen = new Set();
    const childIssues = [...nextGen, ...classic].filter(i => {
      if (seen.has(i.id)) return false;
      seen.add(i.id);
      return true;
    });

    // Build per-epic ticket counts from known children
    const counts = {};
    for (const issue of childIssues) {
      const epicKey = issue.fields.parent?.key || issue.fields.customfield_10014;
      if (!epicKey) continue;
      if (!counts[epicKey]) counts[epicKey] = { dn: 0, ip: 0, td: 0 };
      counts[epicKey][bucketStatus(issue.fields.status.name)]++;
    }

    // Milestone CC dates in order — epics bucket into the earliest CC >= their due date
    const CC_DATES = ['2026-04-24', '2026-05-08', '2026-05-29', '2026-06-12'];

    function assignTrain(dueDate) {
      if (!dueDate) return '26.06.2';
      const TRAINS = ['26.05', '26.05.2', '26.06', '26.06.2'];
      const due = new Date(dueDate);
      for (let i = 0; i < CC_DATES.length; i++) {
        if (due <= new Date(CC_DATES[i])) return TRAINS[i];
      }
      return '26.06.2';
    }

    const assignments = await assignmentStore.get();

    // Orphaned tickets: have the emerald-q2 label but their parent epic
    // is not itself an emerald-q2 epic (or they have no parent epic at all)
    const orphanedTickets = labeledTickets
      .filter(issue => {
        const parentKey = issue.fields.parent?.key || issue.fields.customfield_10014;
        return !parentKey || !epicKeySet.has(parentKey);
      })
      .map(issue => {
        const due = issue.fields.duedate || null;
        return {
          key: issue.key,
          s: issue.fields.summary,
          t: getTeam(issue.key),
          st: issue.fields.status.name,
          due,
          train: assignments[issue.key] || assignTrain(due),
        };
      });

    const epics = epicIssues.map((issue) => {
      const key = issue.key;
      const displaySt = epicDisplayStatus(issue.fields.status.name);
      const c = counts[key] || { dn: 0, ip: 0, td: 0 };
      const due = issue.fields.duedate || null;
      // Manual assignment takes priority; fall back to due-date bucketing
      const train = assignments[key] || assignTrain(due);
      return {
        key,
        s: issue.fields.summary,
        t: getTeam(key),
        st: displaySt,
        cat: displaySt === 'To Do' ? 'td' : 'ip',
        due,
        train,
        dn: c.dn,
        ip: c.ip,
        td: c.td,
      };
    });

    res.json({ epics, orphanedTickets, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Emerald tracker running → http://localhost:${PORT}`);
    });
  })
  .catch(err => {
    console.error('Database init failed:', err.message);
    process.exit(1);
  });
