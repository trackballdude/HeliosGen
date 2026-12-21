/**
 * The workflow node catalogue and connection rules, in one place.
 *
 * Used by the canvas (`isValidConnection` in WorkflowCanvas) and by the MCP
 * tools (`list_node_types`, and later `edit_workflow`), so Claude and the
 * editor can't disagree about what connects to what.
 *
 * Plain data and pure functions only: safe to import on the server and in the browser.
 */
import { VIDEO_MODELS } from "@/lib/modelConfig";

export type DataType = "text" | "image" | "video" | "audio";

export interface PortSpec {
  /** Handle id on the node; null for a node's single unnamed output. */
  handle: string | null;
  label: string;
  dataType: DataType;
  /** Max connections into this input (inputs only). Omitted = no fixed limit. */
  max?: number;
  notes?: string;
}

export interface SettingSpec {
  key: string;
  type: "string" | "number" | "boolean" | "string[]";
  description: string;
  /** Set by the app (generation results, status); not meant to be edited directly. */
  readOnly?: boolean;
}

export interface NodeTypeSpec {
  type: string;
  label: string;
  description: string;
  inputs: PortSpec[];
  outputs: PortSpec[];
  settings: SettingSpec[];
}

const VIDEO_OUTPUTS: PortSpec[] = [
  { handle: "startFrameOut", label: "Start frame",     dataType: "image" },
  { handle: "endFrameOut",   label: "End frame",       dataType: "image" },
  { handle: "imagePickOut",  label: "Image pick",      dataType: "image", notes: "A frame picked from the video" },
  { handle: "videoRefOut",   label: "Reference video", dataType: "video" },
  { handle: "audioRefOut",   label: "Reference audio", dataType: "audio" },
];

const STATUS: SettingSpec = {
  key: "status", type: "string", readOnly: true,
  description: "idle | pending | running | done | error",
};

export const NODE_TYPES: NodeTypeSpec[] = [
  {
    type: "promptNode",
    label: "Text",
    description: "A text prompt. Feeds the prompt input of image and video generators.",
    inputs: [],
    outputs: [{ handle: null, label: "Text", dataType: "text" }],
    settings: [
      { key: "prompt",   type: "string", description: "The prompt text" },
      { key: "textMode", type: "string", description: "Editor mode: text | json | yaml" },
    ],
  },
  {
    type: "assistantNode",
    label: "Assistant",
    description: "Writes text with a language model from its own instruction; its output can be used as a prompt.",
    inputs: [],
    outputs: [{ handle: "textOut", label: "Text", dataType: "text" }],
    settings: [
      { key: "localPrompt", type: "string", description: "Instruction for the assistant" },
      { key: "model",       type: "string", description: "Language model id" },
      { key: "outputText",  type: "string", readOnly: true, description: "The generated text" },
      STATUS,
    ],
  },
  {
    type: "imageInputNode",
    label: "Image",
    description: "A reference image. Added empty by Claude; the user drops or pastes an image into it in the editor.",
    inputs: [],
    outputs: [{ handle: null, label: "Image", dataType: "image" }],
    settings: [
      { key: "imageUrl", type: "string", readOnly: true, description: "URL of the uploaded image" },
      { key: "r2Url",    type: "string", readOnly: true, description: "Stored copy of the uploaded image" },
    ],
  },
  {
    type: "videoInputNode",
    label: "Video",
    description: "A video. Outputs frames, the video itself and its audio as references. Added empty by Claude; the user drops the video into it in the editor.",
    inputs: [],
    outputs: VIDEO_OUTPUTS,
    settings: [
      { key: "videoUrl",  type: "string", readOnly: true, description: "URL of the uploaded video" },
      { key: "trimStart", type: "number", description: "Trim start, seconds" },
      { key: "trimEnd",   type: "number", description: "Trim end, seconds" },
    ],
  },
  {
    type: "generateNode",
    label: "Image Generator",
    description: "Generates images from a prompt and optional reference images. Models: see list_models (kind: image).",
    inputs: [
      { handle: "prompt", label: "Prompt",           dataType: "text",  max: 1,  notes: "From a Text or Assistant node" },
      { handle: "image",  label: "Reference images", dataType: "image", max: 14, notes: "Each source at most once; the model's maxImages also applies" },
    ],
    outputs: [{ handle: null, label: "Image", dataType: "image" }],
    settings: [
      { key: "model",       type: "string", description: "Image model id (list_models)" },
      { key: "aspectRatio", type: "string", description: "One of the model's ratios" },
      { key: "quality",     type: "string", description: "1k | 2k | 4k, for models that support it" },
      { key: "imageUrl",    type: "string", readOnly: true, description: "The selected generated image" },
      { key: "generations", type: "string[]", readOnly: true, description: "All generated images" },
      STATUS,
    ],
  },
  {
    type: "videoGeneratorNode",
    label: "Video Generator",
    description: "Generates videos. Which inputs exist depends on the selected model (list_models, kind: video, field inputs).",
    inputs: [
      { handle: "prompt",         label: "Prompt",          dataType: "text",  max: 1, notes: "From a Text or Assistant node" },
      { handle: "startFrame",     label: "Start frame",     dataType: "image", max: 1 },
      { handle: "endFrame",       label: "End frame",       dataType: "image", max: 1 },
      { handle: "resource",       label: "Reference image", dataType: "image", notes: "Max per model (list_models limits.referenceImages); each source at most once; none for motion-control models" },
      { handle: "videoRef",       label: "Motion video",    dataType: "video", max: 1, notes: "From a Video or Video Generator node" },
      { handle: "referenceVideo", label: "Reference video", dataType: "video", notes: "Max per model (list_models limits.referenceVideos); each source at most once" },
      { handle: "audioRef",       label: "Reference audio", dataType: "audio", notes: "Max per model (list_models limits.referenceAudios); each source at most once" },
    ],
    outputs: VIDEO_OUTPUTS,
    settings: [
      { key: "videoModel",     type: "string",  description: "Video model id (list_models)" },
      { key: "aspectRatio",    type: "string",  description: "One of the model's ratios" },
      { key: "duration",       type: "number",  description: "Seconds; one of the model's durations" },
      { key: "klingMode",      type: "string",  description: "Model mode, for models with modes" },
      { key: "grokResolution", type: "string",  description: "Resolution, for models with resolutions" },
      { key: "sound",          type: "boolean", description: "Generate sound, for models that support it" },
      { key: "seed",           type: "number",  description: "Seed, for models that support it" },
      { key: "veoMode",        type: "string",  description: "Veo: frames | references" },
      { key: "videoUrl",       type: "string",  readOnly: true, description: "The selected generated video" },
      { key: "generations",    type: "string[]", readOnly: true, description: "All generated videos" },
      STATUS,
    ],
  },
  {
    type: "groupNode",
    label: "Group",
    description: "A frame grouping other nodes. No inputs or outputs.",
    inputs: [],
    outputs: [],
    settings: [
      { key: "color",     type: "string",   description: "Frame colour, e.g. #3b82f6" },
      { key: "memberIds", type: "string[]", description: "Ids of the grouped nodes" },
      { key: "locked",    type: "boolean",  description: "Locked against edits" },
    ],
  },
];

/** Human-readable label for each node type, including the counter */
export function getNodeLabel(type: string, n: number): string {
  if (type === "assistantNode") return "ASSISTANT";
  const map: Record<string, string> = {
    promptNode:          `Text #${n}`,
    imageInputNode:      `Image #${n}`,
    generateNode:        `Image Generator #${n}`,
    videoGeneratorNode:  `Video Generator #${n}`,
  };
  return map[type] ?? `Node #${n}`;
}

export function getNodeTypeSpec(type: string | undefined): NodeTypeSpec | undefined {
  return NODE_TYPES.find((t) => t.type === type);
}

// ── Connection rules ─────────────────────────────────────────────────────────

export interface ConnectionLike {
  source: string | null;
  target: string | null;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}
export interface NodeLike { id: string; type?: string; data?: Record<string, unknown> }
export interface EdgeLike { source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }

/**
 * Whether `connection` may be added to a workflow with these nodes and edges.
 * This is the canvas's rule set (moved here unchanged from WorkflowCanvas).
 */
export function isConnectionAllowed(connection: ConnectionLike, nodes: NodeLike[], edges: EdgeLike[]): boolean {
  // Prevent self-loops
  if (connection.source === connection.target) return false;

  const source = nodes.find((n) => n.id === connection.source);
  const target = nodes.find((n) => n.id === connection.target);

  // Ref nodes are pure sources — nothing functional can connect into them.
  // Exception: the decorative input handles accept any wire but do nothing with it.
  if (target?.type === "imageInputNode" || target?.type === "videoInputNode") {
    return connection.targetHandle === "decorativeText" || connection.targetHandle === "decorativeImage";
  }

  // Prompt handles only accept text-producing nodes
  if (
    connection.targetHandle === "prompt" &&
    source?.type !== "promptNode" &&
    source?.type !== "assistantNode"
  ) return false;

  // videoRef handle only accepts video nodes
  if (connection.targetHandle === "videoRef") {
    if (source?.type !== "videoInputNode" && source?.type !== "videoGeneratorNode") return false;
  }

  // Image/resource handles do not accept text (prompt) nodes
  if (
    source?.type === "promptNode" &&
    (connection.targetHandle === "image" ||
      connection.targetHandle === "resource" ||
      connection.targetHandle === "startFrame" ||
      connection.targetHandle === "endFrame" ||
      connection.targetHandle === "videoRef")
  ) return false;

  if (target?.type === "generateNode") {
    if (connection.targetHandle === "prompt") {
      const taken = edges.some(
        (e) => e.target === connection.target && e.targetHandle === "prompt"
      );
      if (taken) return false;
    }
    if (connection.targetHandle === "image") {
      const count = edges.filter(
        (e) => e.target === connection.target && e.targetHandle === "image"
      ).length;
      if (count >= 14) return false;

      // Same image source cannot be connected twice to the same node
      const duplicate = edges.some(
        (e) =>
          e.source === connection.source &&
          e.target === connection.target &&
          e.targetHandle === "image"
      );
      if (duplicate) return false;
    }
  }

  // Video generator: prompt/startFrame/endFrame accept 1 each; resource accepts up to 3
  if (target?.type === "videoGeneratorNode") {
    const videoModelId = (target.data?.videoModel as string | undefined) ?? "kling-3.0";
    const videoCfg = VIDEO_MODELS.find((m) => m.id === videoModelId);
    const isMotionControl = videoCfg?.apiInput.useMotionControl === true;

    // Only allow handles that the selected model actually supports
    if (connection.targetHandle && !videoCfg?.handles.includes(connection.targetHandle as never)) {
      return false;
    }

    if (
      connection.targetHandle === "prompt" ||
      connection.targetHandle === "startFrame" ||
      connection.targetHandle === "endFrame"
    ) {
      const taken = edges.some(
        (e) => e.target === connection.target && e.targetHandle === connection.targetHandle
      );
      if (taken) return false;
    }
    if (connection.targetHandle === "resource") {
      // Motion control uses videoRef instead — resource is blocked above via handles check.
      // Per-model limit, as the node and the gallery show it (default 3).
      const maxResources = isMotionControl ? 0 : (videoCfg?.maxResources ?? 3);
      const count = edges.filter(
        (e) => e.target === connection.target && e.targetHandle === "resource"
      ).length;
      if (count >= maxResources) return false;
      // Same source can't connect twice via resource
      const dup = edges.some(
        (e) => e.source === connection.source && e.target === connection.target && e.targetHandle === "resource"
      );
      if (dup) return false;
    }
    if (connection.targetHandle === "referenceVideo" || connection.targetHandle === "audioRef") {
      const max = connection.targetHandle === "referenceVideo"
        ? (videoCfg?.maxReferenceVideos ?? 3)
        : (videoCfg?.maxReferenceAudios ?? 3);
      const count = edges.filter(
        (e) => e.target === connection.target && e.targetHandle === connection.targetHandle
      ).length;
      if (count >= max) return false;
      const dup = edges.some(
        (e) => e.source === connection.source && e.target === connection.target && e.targetHandle === connection.targetHandle
      );
      if (dup) return false;
    }
    if (connection.targetHandle === "videoRef") {
      // Motion control: only 1 reference video allowed
      const taken = edges.some(
        (e) => e.target === connection.target && e.targetHandle === "videoRef"
      );
      if (taken) return false;
    }
  }

  return true;
}
