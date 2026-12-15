import { AppError, toAppError, type ImageProviderId } from '@bookwriter/shared';

export function mapProviderError(e: unknown, provider: string): AppError {
  if (e instanceof AppError) return e;
  const err = toAppError(e);
  if (err.code === 'internal') {
    return new AppError('provider_error', err.message, { provider, retryable: false });
  }
  return err;
}

export function providerLane(provider: ImageProviderId): 'image_comfyui' | 'image_remote' {
  return provider === 'comfyui' ? 'image_comfyui' : 'image_remote';
}
