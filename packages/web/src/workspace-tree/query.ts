export function treePath(workspace: string, position?: string): string {
  const params = new URLSearchParams({ workspace });
  if (position) params.set("position", position);
  return `/workspaces/tree?${params}`;
}
