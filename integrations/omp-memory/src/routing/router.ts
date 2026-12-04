/**
 * Deterministic read-time source router for OMP.
 * Given a user question, recommends the exact lookup order across personal memory,
 * local repo, meeting transcripts (Plaud/WorkIQ), trackers (Workfront/Jira),
 * and team discussions (Slack/Glean).
 */
export interface RouteStep {
  source: "memory" | "repo" | "plaud" | "workiq" | "workfront" | "slack" | "glean" | "jira";
  toolHint: string;
  reason: string;
}

export interface RoutePlan {
  question: string;
  intent: string[];
  steps: RouteStep[];
}

interface Rule {
  intent: string;
  pattern: RegExp;
  steps: RouteStep[];
}

const RULES: Rule[] = [
  {
    intent: "meetings_and_transcripts",
    pattern: /\b(meeting|transcript|recording|plaud|call|sync|1:1|standup|council|discussed|action items? from)\b/i,
    steps: [
      {
        source: "memory",
        toolHint: "memory_query (kinds: [meeting_note, action_item, decision])",
        reason: "Check already-extracted meeting notes and action items first.",
      },
      {
        source: "plaud",
        toolHint: "skill://plaud-find -> skill://plaud-read",
        reason: "Search recorded Plaud meetings for exact transcript details.",
      },
      {
        source: "workiq",
        toolHint: "skill://workiq (Teams meetings / calendar / email)",
        reason: "Check Teams meeting transcripts or calendar context if not in Plaud.",
      },
    ],
  },
  {
    intent: "decisions_and_history",
    pattern: /\b(why did we|decision|decided|trade-?off|supersede|earlier|last week|what did we agree|working style|preference)\b/i,
    steps: [
      {
        source: "memory",
        toolHint: "memory_query (kinds: [decision, project_state, working_style])",
        reason: "Check personal/cross-project decisions and working preferences.",
      },
      {
        source: "repo",
        toolHint: "read PROJECT_STATE.md, STRATEGY.md, .project/README.md, docs/plans/",
        reason: "Verify against repo-local authoritative docs.",
      },
      {
        source: "glean",
        toolHint: "mcp__glean_search",
        reason: "Search internal docs/wiki if the decision spans broader teams.",
      },
    ],
  },
  {
    intent: "work_tracking_and_bugs",
    pattern: /\b(bug|issue|ticket|epic|commit|status report|workfront|jira|sprint|roadmap|milestone|task)\b/i,
    steps: [
      {
        source: "memory",
        toolHint: "memory_query (kinds: [project_state, action_item])",
        reason: "Check recent personal context and open action items.",
      },
      {
        source: "workfront",
        toolHint: "mcp__workfront_hub_insights_find_workfront_data",
        reason: "Live Workfront issues, projects, and epics are authoritative for bugs/commits.",
      },
      {
        source: "jira",
        toolHint: "mcp__mcp_atlassian_jira_search",
        reason: "Check Jira only for teams tracking work there.",
      },
    ],
  },
  {
    intent: "team_discussions",
    pattern: /\b(slack|said|asked|thread|channel|dm|announcement|who said|team discussion)\b/i,
    steps: [
      {
        source: "slack",
        toolHint: "mcp__adobe_slack_slack_search_messages",
        reason: "Live Slack threads are primary for team discussions.",
      },
      {
        source: "glean",
        toolHint: "mcp__glean_search",
        reason: "Cross-app fallback across Slack, Outlook, Confluence, and SharePoint.",
      },
      {
        source: "memory",
        toolHint: "memory_query",
        reason: "Check if a durable decision or follow-up was already distilled.",
      },
    ],
  },
  {
    intent: "code_and_architecture",
    pattern: /\b(code|function|class|file|repo|git|mr|pr|branch|build|test|deploy|argocd|error|stack)\b/i,
    steps: [
      {
        source: "repo",
        toolHint: "read / grep / lsp in current repo",
        reason: "Code and tests are ground truth for implementation details.",
      },
      {
        source: "memory",
        toolHint: "memory_query (kinds: [decision, project_state])",
        reason: "Recover why the code is shaped this way or prior failed approaches.",
      },
    ],
  },
];

export function planQueryRoute(question: string): RoutePlan {
  const intents: string[] = [];
  const seenSources = new Set<string>();
  const steps: RouteStep[] = [];

  for (const rule of RULES) {
    if (rule.pattern.test(question)) {
      intents.push(rule.intent);
      for (const step of rule.steps) {
        if (!seenSources.has(step.source)) {
          seenSources.add(step.source);
          steps.push(step);
        }
      }
    }
  }

  if (steps.length === 0) {
    intents.push("general");
    steps.push(
      {
        source: "memory",
        toolHint: "memory_query",
        reason: "Start with personal/project memory for prior context and decisions.",
      },
      {
        source: "repo",
        toolHint: "read / grep in current repo",
        reason: "Check current repository state if working in a project.",
      },
      {
        source: "glean",
        toolHint: "mcp__glean_search",
        reason: "Fall back to enterprise search if not found locally.",
      },
    );
  }

  return { question, intent: intents, steps };
}
