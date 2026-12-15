export interface ComfyBindingTarget {
  nodeId: string;
  field: string;
}

export interface ComfyWorkflowBindings {
  useCase: 'cover' | 'scene';
  version: string;
  bindings: {
    prompt: ComfyBindingTarget;
    negativePrompt: ComfyBindingTarget;
    seed: ComfyBindingTarget;
    width: ComfyBindingTarget;
    height: ComfyBindingTarget;
    checkpoint: ComfyBindingTarget;
    saveImage: { nodeId: string };
    loadImage?: { nodeId: string; field?: string };
  };
  aspects?: Record<string, { width: number; height: number }>;
  steps?: { steps?: number; cfg?: number };
  samplerNode?: { nodeId: string; stepsField?: string; cfgField?: string };
}

export interface ComfyWorkflowTemplate {
  template: Record<string, any>;
  bindings: ComfyWorkflowBindings;
}

function sdxlTemplate(): Record<string, any> {
  return {
    '4': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' },
    },
    '6': {
      class_type: 'CLIPTextEncode',
      inputs: { text: '', clip: ['4', 1] },
    },
    '7': {
      class_type: 'CLIPTextEncode',
      inputs: { text: '', clip: ['4', 1] },
    },
    '5': {
      class_type: 'EmptyLatentImage',
      inputs: { width: 832, height: 1248, batch_size: 1 },
    },
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed: 0,
        steps: 25,
        cfg: 6.5,
        sampler_name: 'euler',
        scheduler: 'normal',
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '8': {
      class_type: 'VAEDecode',
      inputs: { samples: ['3', 0], vae: ['4', 2] },
    },
    '9': {
      class_type: 'SaveImage',
      inputs: { filename_prefix: 'BookWriter', images: ['8', 0] },
    },
  };
}

export const DEFAULT_COMFY_WORKFLOWS: Record<'cover' | 'scene', ComfyWorkflowTemplate> = {
  cover: {
    template: sdxlTemplate(),
    bindings: {
      useCase: 'cover',
      version: 'v1',
      bindings: {
        prompt: { nodeId: '6', field: 'text' },
        negativePrompt: { nodeId: '7', field: 'text' },
        seed: { nodeId: '3', field: 'seed' },
        width: { nodeId: '5', field: 'width' },
        height: { nodeId: '5', field: 'height' },
        checkpoint: { nodeId: '4', field: 'ckpt_name' },
        saveImage: { nodeId: '9' },
      },
      aspects: {
        '2:3': { width: 832, height: 1248 },
        '3:2': { width: 1216, height: 832 },
        '16:9': { width: 1216, height: 704 },
        '1:1': { width: 1024, height: 1024 },
      },
      steps: { steps: 25, cfg: 6.5 },
      samplerNode: { nodeId: '3', stepsField: 'steps', cfgField: 'cfg' },
    },
  },
  scene: {
    template: sdxlTemplate(),
    bindings: {
      useCase: 'scene',
      version: 'v1',
      bindings: {
        prompt: { nodeId: '6', field: 'text' },
        negativePrompt: { nodeId: '7', field: 'text' },
        seed: { nodeId: '3', field: 'seed' },
        width: { nodeId: '5', field: 'width' },
        height: { nodeId: '5', field: 'height' },
        checkpoint: { nodeId: '4', field: 'ckpt_name' },
        saveImage: { nodeId: '9' },
      },
      aspects: {
        '3:2': { width: 1216, height: 832 },
        '16:9': { width: 1216, height: 704 },
        '1:1': { width: 1024, height: 1024 },
        '2:3': { width: 832, height: 1248 },
      },
      steps: { steps: 25, cfg: 6.5 },
      samplerNode: { nodeId: '3', stepsField: 'steps', cfgField: 'cfg' },
    },
  },
};
