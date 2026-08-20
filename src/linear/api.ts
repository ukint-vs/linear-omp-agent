import { config } from "../config.js";
import { readJsonFile, writePrivateJsonFile, type TokenRecord } from "../storage.js";
import { z } from "zod";

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
const REFRESH_SKEW_MS = 5 * 60 * 1000;

type StoredInstallation = TokenRecord & {
  installed_at: number;
  updated_at: number;
};

type TokenStore = {
  default_app_user_id?: string;
  installations: Record<string, StoredInstallation>;
};

type LinearTokenResponse = {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in: number;
  scope?: string | string[];
};

type GraphqlResponse<T> = {
  data?: T;
  errors?: Array<{ message: string; path?: Array<string | number> }>;
};
const WorkflowStateSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
});
const IssueUpdateResponseSchema = z.object({
  issueUpdate: z.object({ success: z.boolean() }),
});

const PageInfoSchema = z.object({
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable(),
});

function connectionSchema<T extends z.ZodTypeAny>(node: T) {
  return z.object({
    nodes: z.array(node),
    pageInfo: PageInfoSchema,
  });
}

const IssueReferenceSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
});

const LabelSchema = z.object({
  id: z.string(),
  name: z.string(),
});

const IssueExecutionPageSchema = z.object({
  issue: z.object({
    id: z.string(),
    identifier: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    url: z.string(),
    branchName: z.string(),
    state: WorkflowStateSchema,
    team: z.object({
      states: connectionSchema(WorkflowStateSchema),
    }),
    parent: IssueReferenceSchema.nullable(),
    children: connectionSchema(IssueReferenceSchema).optional(),
    project: LabelSchema.nullable(),
    projectMilestone: LabelSchema.nullable(),
    labels: connectionSchema(LabelSchema).optional(),
    inverseRelations: connectionSchema(z.object({
      id: z.string(),
      type: z.string(),
      issue: IssueReferenceSchema.extend({ state: WorkflowStateSchema }),
    })).optional(),
  }).nullable(),
});

export type IssueExecutionContext = {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  branchName: string;
  state: { id: string; name: string; type: string };
  teamStates: Array<{ id: string; name: string; type: string }>;
  parent: { id: string; identifier: string; title: string } | null;
  children: Array<{ id: string; identifier: string; title: string }>;
  project: { id: string; name: string } | null;
  milestone: { id: string; name: string } | null;
  labels: Array<{ id: string; name: string }>;
  blockers: Array<{
    relationId: string;
    unresolved: boolean;
    source: {
      id: string;
      identifier: string;
      title: string;
      state: { id: string; name: string; type: string };
    };
  }>;
};

export type AgentActivityContent =
  | { type: "thought"; body: string }
  | { type: "response"; body: string }
  | { type: "error"; body: string }
  | { type: "elicitation"; body: string }
  | { type: "action"; action: string; parameter: string; result?: string };

function now() {
  return Date.now();
}

function tokenStoreFallback(): TokenStore {
  return { installations: {} };
}

async function readTokenStore(): Promise<TokenStore> {
  return readJsonFile<TokenStore>(config.TOKEN_STORE_PATH, tokenStoreFallback());
}

async function writeTokenStore(store: TokenStore): Promise<void> {
  await writePrivateJsonFile(config.TOKEN_STORE_PATH, store);
}

async function selectInstallation(): Promise<{ store: TokenStore; appUserId: string; installation: StoredInstallation }> {
  const store = await readTokenStore();
  const appUserId = store.default_app_user_id ?? Object.keys(store.installations)[0];

  if (!appUserId) {
    throw new Error("Linear is not installed yet. Visit /linear/install first.");
  }

  const installation = store.installations[appUserId];
  if (!installation) {
    throw new Error("Linear token store is missing the default installation.");
  }

  return { store, appUserId, installation };
}

async function refreshInstallation(
  store: TokenStore,
  appUserId: string,
  installation: StoredInstallation,
): Promise<StoredInstallation> {
  if (!installation.refresh_token) {
    throw new Error("Linear access token expired and no refresh token is stored.");
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: installation.refresh_token,
    client_id: config.LINEAR_CLIENT_ID,
    client_secret: config.LINEAR_CLIENT_SECRET,
  });

  const response = await fetch(LINEAR_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const json = (await response.json()) as Partial<LinearTokenResponse> & { error_description?: string };

  if (!response.ok || !json.access_token || !json.expires_in) {
    throw new Error(`Linear token refresh failed: ${json.error_description ?? `HTTP ${response.status}`}`);
  }

  const refreshed: StoredInstallation = {
    ...installation,
    access_token: json.access_token,
    refresh_token: json.refresh_token ?? installation.refresh_token,
    token_type: json.token_type,
    expires_at: now() + json.expires_in * 1000,
    scope: json.scope,
    updated_at: now(),
  };

  store.installations[appUserId] = refreshed;
  store.default_app_user_id = appUserId;
  await writeTokenStore(store);
  return refreshed;
}

async function getAccessToken(): Promise<string> {
  const { store, appUserId, installation } = await selectInstallation();

  if (installation.expires_at - REFRESH_SKEW_MS > now()) {
    return installation.access_token;
  }

  const refreshed = await refreshInstallation(store, appUserId, installation);
  return refreshed.access_token;
}

export async function linearGraphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  const accessToken = await getAccessToken();

  const response = await fetch(LINEAR_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ query, variables }),
  });

  const json = (await response.json()) as GraphqlResponse<T>;

  if (!response.ok || json.errors?.length) {
    throw new Error(`Linear GraphQL failed: ${json.errors?.[0]?.message ?? `HTTP ${response.status}`}`);
  }

  if (!json.data) {
    throw new Error("Linear GraphQL response did not include data.");
  }

  return json.data;
}

export async function getLinearViewer(): Promise<{ id: string; name?: string }> {
  const data = await linearGraphql<{ viewer: { id: string; name?: string } }>(
    "query Viewer { viewer { id name } }",
  );
  return data.viewer;
}

export async function setIssueState(issueId: string, stateId: string): Promise<void> {
  const data = IssueUpdateResponseSchema.parse(await linearGraphql<unknown>(
    `mutation IssueUpdate($issueId: String!, $stateId: String!) {
      issueUpdate(id: $issueId, input: { stateId: $stateId }) {
        success
      }
    }`,
    { issueId, stateId },
  ));

  if (!data.issueUpdate.success) {
    throw new Error("Linear issueUpdate returned success=false");
  }
}

function nextPageCursor(
  collection: string,
  pageInfo: z.infer<typeof PageInfoSchema>,
): string | null {
  if (!pageInfo.hasNextPage) return null;
  if (!pageInfo.endCursor) {
    throw new Error(`Linear ${collection} pagination is incomplete: hasNextPage=true without endCursor.`);
  }
  return pageInfo.endCursor;
}

export async function getIssueExecutionContext(identifier: string): Promise<IssueExecutionContext> {
  const query = `query IssueExecutionContext(
    $identifier: String!
    $childrenAfter: String
    $labelsAfter: String
    $relationsAfter: String
    $includeChildren: Boolean!
    $includeLabels: Boolean!
    $includeRelations: Boolean!
  ) {
    issue(id: $identifier) {
      id
      identifier
      title
      description
      url
      branchName
      state { id name type }
      team {
        states(first: 250) {
          nodes { id name type }
          pageInfo { hasNextPage endCursor }
        }
      }
      parent { id identifier title }
      children(first: 50, after: $childrenAfter) @include(if: $includeChildren) {
        nodes { id identifier title }
        pageInfo { hasNextPage endCursor }
      }
      project { id name }
      projectMilestone { id name }
      labels(first: 50, after: $labelsAfter) @include(if: $includeLabels) {
        nodes { id name }
        pageInfo { hasNextPage endCursor }
      }
      inverseRelations(first: 50, after: $relationsAfter) @include(if: $includeRelations) {
        nodes {
          id
          type
          issue {
            id
            identifier
            title
            state { id name type }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`;

  let childrenAfter: string | null = null;
  let labelsAfter: string | null = null;
  let relationsAfter: string | null = null;
  let includeChildren = true;
  let includeLabels = true;
  let includeRelations = true;
  let result: IssueExecutionContext | null = null;

  do {
    const page = IssueExecutionPageSchema.parse(await linearGraphql<unknown>(query, {
      identifier,
      childrenAfter,
      labelsAfter,
      relationsAfter,
      includeChildren,
      includeLabels,
      includeRelations,
    }));
    const issue = page.issue;
    if (!issue) throw new Error(`Linear issue ${identifier} was not found.`);
    if (issue.team.states.pageInfo.hasNextPage) {
      throw new Error("Linear team workflow states pagination is incomplete.");
    }

    result ??= {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description,
      url: issue.url,
      branchName: issue.branchName,
      state: issue.state,
      teamStates: issue.team.states.nodes,
      parent: issue.parent,
      children: [],
      project: issue.project,
      milestone: issue.projectMilestone,
      labels: [],
      blockers: [],
    };

    if (includeChildren) {
      if (!issue.children) throw new Error("Linear children pagination response was incomplete.");
      result.children.push(...issue.children.nodes);
      childrenAfter = nextPageCursor("children", issue.children.pageInfo);
      includeChildren = childrenAfter !== null;
    }

    if (includeLabels) {
      if (!issue.labels) throw new Error("Linear labels pagination response was incomplete.");
      result.labels.push(...issue.labels.nodes);
      labelsAfter = nextPageCursor("labels", issue.labels.pageInfo);
      includeLabels = labelsAfter !== null;
    }

    if (includeRelations) {
      if (!issue.inverseRelations) throw new Error("Linear inverse relations pagination response was incomplete.");
      result.blockers.push(...issue.inverseRelations.nodes
        .filter((relation) => relation.type === "blocks")
        .map((relation) => ({
          relationId: relation.id,
          unresolved: relation.issue.state.type !== "completed" && relation.issue.state.type !== "canceled",
          source: relation.issue,
        })));
      relationsAfter = nextPageCursor("inverse relations", issue.inverseRelations.pageInfo);
      includeRelations = relationsAfter !== null;
    }
  } while (includeChildren || includeLabels || includeRelations);

  if (!result) throw new Error(`Linear issue ${identifier} returned no execution context.`);
  return result;
}

export async function createAgentActivity(
  agentSessionId: string,
  content: AgentActivityContent,
  options?: { ephemeral?: boolean },
): Promise<{ id: string }> {
  const data = await linearGraphql<{ agentActivityCreate: { success: boolean; agentActivity: { id: string } } }>(
    `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
      agentActivityCreate(input: $input) {
        success
        agentActivity { id }
      }
    }`,
    {
      input: {
        agentSessionId,
        content,
        ephemeral: options?.ephemeral,
      },
    },
  );

  if (!data.agentActivityCreate.success) {
    throw new Error("Linear agentActivityCreate returned success=false");
  }

  return { id: data.agentActivityCreate.agentActivity.id };
}
