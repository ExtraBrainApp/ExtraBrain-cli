import { CliApiError } from './apiClient.service'
import type { SessionCapability } from './types'

export type DocumentCapability =
  | 'documentGroups'
  | 'documentImport'
  | 'documentMetadata'
  | 'extractedText'
  | 'indexedSearch'
  | 'originalExport'
  | 'revisionSafeDelete'

export type ProfileCapability =
  | 'profileRead'
  | 'profileWrite'
  | 'profileSelection'
  | 'profileActions'

export const requireCapabilities = (
  discovery: Record<string, unknown>,
  required: readonly DocumentCapability[]
): void => {
  if (discovery.apiVersion !== 'v1') {
    throw new CliApiError('UNSUPPORTED_API_VERSION', 'ExtraBrain API version is unsupported')
  }
  if (discovery.available !== true) {
    throw new CliApiError('UNSUPPORTED_CAPABILITY', 'ExtraBrain document API is unavailable')
  }
  const capabilities = discovery.capabilities
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw new CliApiError('UNSUPPORTED_CAPABILITY', 'ExtraBrain did not advertise document capabilities')
  }
  for (const capability of required) {
    if ((capabilities as Record<string, unknown>)[capability] !== true) {
      throw new CliApiError('UNSUPPORTED_CAPABILITY', `ExtraBrain does not support ${capability}`)
    }
  }
}

export const requireSessionCapabilities = (
  discovery: Record<string, unknown>,
  required: readonly SessionCapability[]
): void => {
  if (discovery.apiVersion !== 'v1' || discovery.sessionApiVersion !== 'v1') {
    throw new CliApiError('UNSUPPORTED_API_VERSION', 'ExtraBrain session API v1 is required')
  }
  const capabilities = discovery.capabilities
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw new CliApiError('UNSUPPORTED_CAPABILITY', 'ExtraBrain did not advertise session capabilities')
  }
  for (const capability of required) {
    if ((capabilities as Record<string, unknown>)[capability] !== true) {
      throw new CliApiError('UNSUPPORTED_CAPABILITY', `ExtraBrain does not support ${capability}`)
    }
  }
}

export const requireProfileCapabilities = (
  discovery: Record<string, unknown>,
  required: readonly ProfileCapability[]
): void => {
  if (discovery.apiVersion !== 'v1' || discovery.profileApiVersion !== 'v1') {
    throw new CliApiError('UNSUPPORTED_API_VERSION', 'ExtraBrain profile API v1 is required')
  }
  const capabilities = discovery.capabilities
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw new CliApiError('UNSUPPORTED_CAPABILITY', 'ExtraBrain did not advertise profile capabilities')
  }
  for (const capability of required) {
    if ((capabilities as Record<string, unknown>)[capability] !== true) {
      throw new CliApiError('UNSUPPORTED_CAPABILITY', `ExtraBrain does not support ${capability}`)
    }
  }
}
