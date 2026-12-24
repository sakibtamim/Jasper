import {
    JASPER_PLUGIN_SDK_VERSION,
    KNOWN_PLUGIN_CAPABILITIES,
    PluginCapability,
    PluginManifest,
} from '@jasper/types';
import semver from 'semver';

import logger from '../logger.js';

const KNOWN_CAPABILITY_SET: ReadonlySet<string> = new Set(KNOWN_PLUGIN_CAPABILITIES);
const VALID_RUNTIME_PROFILES: ReadonlySet<string> = new Set(['self-hosted', 'hosted']);

function isRelativeSafePath(filePath: string): boolean {
    return !filePath.includes('..') && !filePath.startsWith('/') && !filePath.startsWith('\\');
}

export interface ManifestValidationResult {
    valid: boolean;
    errors: string[];
    manifest?: PluginManifest;
}

/**
 * Validates a plugin manifest for structure, ID constraints, semver, SDK compatibility,
 * and declared capabilities (HJ-OSS-10).
 */
export function validatePluginManifest(
    rawManifest: unknown,
    coreVersion: string = JASPER_PLUGIN_SDK_VERSION,
    strict: boolean = false,
): ManifestValidationResult {
    const errors: string[] = [];

    if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
        return {
            valid: false,
            errors: ['Plugin manifest must be a non-null JSON object'],
        };
    }

    const manifest = rawManifest as Partial<PluginManifest>;

    // 1. ID Validation
    if (!manifest.id || typeof manifest.id !== 'string') {
        errors.push("Missing required field 'id'");
    } else if (!/^[a-z0-9-]+$/.test(manifest.id)) {
        errors.push(
            `Invalid plugin 'id': '${manifest.id}'. Must be lowercase, alphanumeric, and dashes only.`,
        );
    }

    // 2. Name Validation
    if (!manifest.name || typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
        errors.push("Missing required field 'name'");
    }

    // 3. Version Validation
    if (!manifest.version || typeof manifest.version !== 'string') {
        errors.push("Missing required field 'version'");
    } else if (!semver.valid(manifest.version)) {
        errors.push(`Invalid semantic version in 'version': '${manifest.version}'`);
    }

    // 4. SDK Range / Jasper Version Compatibility
    if (
        manifest.sdkVersion !== undefined &&
        (typeof manifest.sdkVersion !== 'string' || manifest.sdkVersion.trim().length === 0)
    ) {
        errors.push("Field 'sdkVersion' must be a non-empty semver range string");
    }
    if (
        manifest.jasperVersion !== undefined &&
        (typeof manifest.jasperVersion !== 'string' || manifest.jasperVersion.trim().length === 0)
    ) {
        errors.push("Field 'jasperVersion' must be a non-empty semver range string");
    }

    const sdkRange = manifest.sdkVersion || manifest.jasperVersion;
    if (sdkRange) {
        if (typeof sdkRange !== 'string' || !semver.validRange(sdkRange)) {
            errors.push(`Invalid semver range in 'sdkVersion': '${sdkRange}'`);
        } else if (coreVersion && !semver.satisfies(coreVersion, sdkRange)) {
            const errorMsg = `Plugin requires SDK version range '${sdkRange}', but core version is '${coreVersion}'`;
            if (strict) {
                errors.push(errorMsg);
            } else {
                logger.warn(`[plugins] Compatibility warning: ${errorMsg}`);
            }
        }
    }

    // 5. Capabilities Validation
    if (manifest.capabilities !== undefined) {
        if (!Array.isArray(manifest.capabilities)) {
            errors.push("Field 'capabilities' must be an array of capability strings");
        } else {
            for (const cap of manifest.capabilities) {
                if (typeof cap !== 'string' || cap.trim().length === 0) {
                    errors.push(`Invalid capability '${String(cap)}': must be a non-empty string`);
                } else if (!KNOWN_CAPABILITY_SET.has(cap)) {
                    errors.push(
                        `Unknown capability '${cap}': must be one of ${KNOWN_PLUGIN_CAPABILITIES.join(', ')}`,
                    );
                }
            }
        }
    }

    // 6. Runtime Profiles Validation
    if (manifest.runtimeProfiles !== undefined) {
        if (!Array.isArray(manifest.runtimeProfiles) || manifest.runtimeProfiles.length === 0) {
            errors.push(
                "Field 'runtimeProfiles' must be a non-empty array of 'self-hosted' or 'hosted'",
            );
        } else {
            for (const profile of manifest.runtimeProfiles) {
                if (typeof profile !== 'string' || !VALID_RUNTIME_PROFILES.has(profile)) {
                    errors.push(
                        `Invalid runtimeProfile '${String(profile)}': must be 'self-hosted' or 'hosted'`,
                    );
                }
            }
        }
    }

    // 7. Entry file traversal prevention
    if (manifest.entry !== undefined) {
        if (typeof manifest.entry !== 'string' || manifest.entry.trim().length === 0) {
            errors.push("Field 'entry' must be a non-empty relative path string");
        } else if (!isRelativeSafePath(manifest.entry)) {
            errors.push(
                `Invalid entry path '${manifest.entry}': must be a relative path within the plugin directory`,
            );
        }
    }

    // 8. Web Config Validation
    if (manifest.web !== undefined) {
        if (!manifest.web || typeof manifest.web !== 'object' || Array.isArray(manifest.web)) {
            errors.push("Field 'web' must be an object");
        } else {
            const web = manifest.web as unknown as Record<string, unknown>;
            if (typeof web.entry !== 'string' || web.entry.trim().length === 0) {
                errors.push("Field 'web.entry' must be a non-empty relative path string");
            } else if (!isRelativeSafePath(web.entry)) {
                errors.push(
                    `Invalid web entry path '${web.entry}': must be a relative path within the plugin directory`,
                );
            }

            if (web.pages !== undefined) {
                if (!Array.isArray(web.pages)) {
                    errors.push("Field 'web.pages' must be an array");
                } else {
                    web.pages.forEach((page, idx) => {
                        if (!page || typeof page !== 'object' || Array.isArray(page)) {
                            errors.push(`Field 'web.pages[${idx}]' must be an object`);
                            return;
                        }
                        const p = page as Record<string, unknown>;
                        if (typeof p.id !== 'string' || p.id.trim().length === 0) {
                            errors.push(`Field 'web.pages[${idx}].id' must be a non-empty string`);
                        }
                        if (
                            typeof p.path !== 'string' ||
                            p.path.trim().length === 0 ||
                            !p.path.startsWith('/')
                        ) {
                            errors.push(
                                `Field 'web.pages[${idx}].path' must be a non-empty string starting with '/'`,
                            );
                        }
                        if (typeof p.component !== 'string' || p.component.trim().length === 0) {
                            errors.push(
                                `Field 'web.pages[${idx}].component' must be a non-empty string`,
                            );
                        }
                        if (
                            p.title !== undefined &&
                            (typeof p.title !== 'string' || p.title.trim().length === 0)
                        ) {
                            errors.push(
                                `Field 'web.pages[${idx}].title' must be a non-empty string`,
                            );
                        }
                    });
                }
            }

            if (web.widgets !== undefined) {
                if (!Array.isArray(web.widgets)) {
                    errors.push("Field 'web.widgets' must be an array");
                } else {
                    web.widgets.forEach((widget, idx) => {
                        if (!widget || typeof widget !== 'object' || Array.isArray(widget)) {
                            errors.push(`Field 'web.widgets[${idx}]' must be an object`);
                            return;
                        }
                        const w = widget as Record<string, unknown>;
                        if (typeof w.id !== 'string' || w.id.trim().length === 0) {
                            errors.push(
                                `Field 'web.widgets[${idx}].id' must be a non-empty string`,
                            );
                        }
                        if (typeof w.slot !== 'string' || w.slot.trim().length === 0) {
                            errors.push(
                                `Field 'web.widgets[${idx}].slot' must be a non-empty string`,
                            );
                        }
                        if (typeof w.component !== 'string' || w.component.trim().length === 0) {
                            errors.push(
                                `Field 'web.widgets[${idx}].component' must be a non-empty string`,
                            );
                        }
                        if (typeof w.order !== 'number' || !Number.isFinite(w.order)) {
                            errors.push(
                                `Field 'web.widgets[${idx}].order' must be a finite number`,
                            );
                        }
                    });
                }
            }

            if (web.navItems !== undefined) {
                if (!Array.isArray(web.navItems)) {
                    errors.push("Field 'web.navItems' must be an array");
                } else {
                    web.navItems.forEach((navItem, idx) => {
                        if (!navItem || typeof navItem !== 'object' || Array.isArray(navItem)) {
                            errors.push(`Field 'web.navItems[${idx}]' must be an object`);
                            return;
                        }
                        const n = navItem as Record<string, unknown>;
                        if (typeof n.id !== 'string' || n.id.trim().length === 0) {
                            errors.push(
                                `Field 'web.navItems[${idx}].id' must be a non-empty string`,
                            );
                        }
                        if (typeof n.label !== 'string' || n.label.trim().length === 0) {
                            errors.push(
                                `Field 'web.navItems[${idx}].label' must be a non-empty string`,
                            );
                        }
                        if (typeof n.icon !== 'string' || n.icon.trim().length === 0) {
                            errors.push(
                                `Field 'web.navItems[${idx}].icon' must be a non-empty string`,
                            );
                        }
                        if (typeof n.href !== 'string' || n.href.trim().length === 0) {
                            errors.push(
                                `Field 'web.navItems[${idx}].href' must be a non-empty string`,
                            );
                        }
                    });
                }
            }
        }
    }

    if (errors.length > 0) {
        return {
            valid: false,
            errors,
        };
    }

    return {
        valid: true,
        errors: [],
        manifest: manifest as PluginManifest,
    };
}

export const PRIVILEGED_CAPABILITIES: readonly PluginCapability[] = [
    'installation:runtime',
    'component:state',
];

/**
 * Checks whether a capability is permitted for the given plugin manifest.
 * For legacy plugins omitting 'capabilities', standard capabilities are permitted,
 * but privileged capabilities (installation:runtime, component:state) must be explicitly opted into.
 * For versioned plugins declaring 'capabilities', only explicitly listed capabilities are permitted.
 */
export function isCapabilityDeclared(
    manifest: PluginManifest | undefined,
    capability: PluginCapability,
): boolean {
    if (!manifest || manifest.capabilities === undefined) {
        // Privileged capabilities require explicit declaration even in legacy plugins
        if (PRIVILEGED_CAPABILITIES.includes(capability)) {
            return false;
        }
        return true;
    }

    return manifest.capabilities.includes(capability);
}
