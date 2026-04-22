export type WSMessage =
  | { type: "text_chunk"; content: string }
  | { type: "stage_start"; node_id: string }
  | { type: "stage_complete"; node_id: string }
  | { type: "tool_use"; tool_name: string }
  | { type: "thinking"; tool: string }
  | { type: "approval_required"; stage: string; summary: string; options: string[] }
  | { type: "human_input"; prompt: string }
  | { type: "human_input_notify"; message: string }
  | { type: "artifact_updated"; file_path: string; presigned_url?: string }
  | { type: "workflow_complete" }
  | { type: "error"; message: string };

export interface ChatMessage {
  id: string;
  type:
    | "user"
    | "ai_text"
    | "stage_start"
    | "stage_complete"
    | "tool_use"
    | "thinking"
    | "approval_required"
    | "human_input"
    | "human_input_notify"
    | "error"
    | "workflow_complete";
  content: string;
  timestamp: number;
  metadata?: {
    node_id?: string;
    tool_name?: string;
    stage?: string;
    summary?: string;
    options?: string[];
    prompt?: string;
  };
  resolved?: boolean;
}

export interface ArtifactFile {
  filePath: string;
  content: string | null;
  objectUrl: string | null;   // Blob URL for binary files (images)
  loading: boolean;
  error: string | null;
}
