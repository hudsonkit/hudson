// ---------------------------------------------------------------------------
// AppInstance — one live window at runtime.
// A workspace's `apps: WorkspaceAppConfig[]` is the authoring seed; once the
// shell is running, a separate `instances: AppInstance[]` list is authoritative
// and can grow (via spawn/duplicate) or shrink (via close).
// ---------------------------------------------------------------------------
export interface AppInstance {
  /** Unique across a workspace. Doubles as the localStorage scope key. */
  instanceId: string;
  /** References the HudsonApp this is an instance of. */
  appId: string;
  /** Optional user-overridable title; when omitted the shell derives one. */
  title?: string;
  /** Persisted window bounds snapshot (authoring seed copies this from
   *  defaultWindowBounds; runtime spawns derive from the canvas centre). */
  bounds?: { x: number; y: number; w: number; h: number };
  /** Serializable restore params, owned by the app (HUD-015). They name
   *  durable objects, never live handles or content snapshots. */
  params?: unknown;
  /** The app's params version when `params` was written (HUD-015). */
  paramsVersion?: number;
  /** HudsonKit increments this on each cross-window transfer. Absent on legacy snapshots. */
  transferGeneration?: number;
}
