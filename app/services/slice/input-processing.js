/**
 * Input conversion and orientation pipeline helpers.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { EXTENSIONS } = require('../../config/constants');
const { PYTHON_EXECUTABLE } = require('../../config/python');
const {
    runCommand,
    throwIfAborted,
    isAbortError,
    PYTHON_HELPER_TIMEOUT_MS
} = require('./command');
const { resolvePythonHelper } = require('./helper-paths');
const { inspectThreeMfArchive } = require('./three-mf');
const { parseThreeMfScope, ambiguousScope } = require('./bambu-source');
const { resolveSlicerExecutable } = require('./engine');
const { emitEvent } = require('../observability/events');
const {
    createOrientationState,
    identityRotationMatrix,
    parseOrientationMetadata
} = require('./orientation-contract');

const MAX_ORIENTATION_METADATA_BYTES = 4096;

/** Per-call budget for Python helpers; the runner clamps it to the native budget. */
const HELPER_COMMAND_OPTIONS = Object.freeze({ timeoutMs: PYTHON_HELPER_TIMEOUT_MS });

/**
 * Bambu Studio's own orienter, asked for the pose it would print. `--export-stl`
 * needs neither a display nor loaded profiles, and the exported triangles keep
 * the submitted order (measured on the production CLI), so `orient.py` can
 * recover the exact rotation from the export and apply it to the submitted
 * geometry itself. The CLI writes `<outputdir>/stl/obj_<n>_<name>.stl`.
 */
const REFERENCE_POSE_ARGS = Object.freeze(['--orient', '1', '--arrange', '0', '--export-stl']);
const REFERENCE_POSE_DIRECTORY_SUFFIX = '_bambu-orient';
const REFERENCE_POSE_MISMATCH_MARKER = 'ORIENTATION_REFERENCE_MISMATCH';

/**
 * Whether automatic orientation should follow the printing engine's own pose.
 * Only the Bambu FDM path prints on the engine that chose the pose; the other
 * engines keep the stable-pose heuristic.
 * @param {'FDM'|'SLA'} technology Active technology mode.
 * @param {'auto'|'preserve'} orientationMode Requested orientation policy.
 * @param {string|undefined} engine Slicer engine key of the request.
 * @returns {boolean} True when the Bambu reference pose is used.
 */
function usesReferencePose(technology, orientationMode, engine) {
    return orientationMode === 'auto' && technology === 'FDM' && engine === 'bambu';
}

/**
 * Classify why the reference pose could not be used. Only a bounded class is
 * returned; native output and paths never reach telemetry.
 * @param {unknown} error Failure raised while exporting or applying the reference.
 * @returns {string} Bounded failure class.
 */
function classifyReferencePoseFailure(error) {
    if (error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError') return 'ORIENTATION_REFERENCE_TIMEOUT';
    if (error?.code === 'NATIVE_OUTPUT_OVERFLOW') return 'ORIENTATION_REFERENCE_OUTPUT_OVERFLOW';
    if (String(error?.stdout || '').includes(REFERENCE_POSE_MISMATCH_MARKER)
        || String(error?.stderr || '').includes(REFERENCE_POSE_MISMATCH_MARKER)) {
        return 'ORIENTATION_REFERENCE_MISMATCH';
    }
    return 'ORIENTATION_REFERENCE_UNAVAILABLE';
}

function resolveReferencePoseDirectory(processableFile, workspace) {
    return workspace.assertContainedPath(processableFile.replace(/\.stl$/i, REFERENCE_POSE_DIRECTORY_SUFFIX));
}

/**
 * Export the engine's chosen pose of the submitted STL into a contained
 * directory beside it and return the single exported STL.
 * @param {string} processableFile STL input path.
 * @param {{assertContainedPath(candidatePath: string): string}} workspace Owning workspace.
 * @param {AbortSignal} [signal] Request cancellation signal.
 * @returns {Promise<string>} Contained reference STL path.
 */
async function produceReferencePose(processableFile, workspace, signal) {
    const outputDirectory = resolveReferencePoseDirectory(processableFile, workspace);
    await fs.mkdir(outputDirectory, { recursive: true });
    await runCommand(
        resolveSlicerExecutable('bambu'),
        [...REFERENCE_POSE_ARGS, '--outputdir', outputDirectory, processableFile],
        { signal, ...HELPER_COMMAND_OPTIONS }
    );
    throwIfAborted(signal);
    const stlDirectory = workspace.assertContainedPath(path.join(outputDirectory, 'stl'));
    const entries = await fs.readdir(stlDirectory, { withFileTypes: true });
    const exported = entries.filter((entry) => entry.isFile() && /\.stl$/i.test(entry.name));
    if (exported.length !== 1) {
        throw Object.assign(
            new Error('The reference pose export did not produce exactly one STL.'),
            { code: 'ORIENTATION_REFERENCE_UNAVAILABLE' }
        );
    }
    const referencePath = workspace.assertContainedPath(path.join(stlDirectory, exported[0].name));
    if (!(await isRegularNonSymlink(referencePath))) {
        throw Object.assign(
            new Error('The reference pose export is not a regular file.'),
            { code: 'ORIENTATION_REFERENCE_UNAVAILABLE' }
        );
    }
    return referencePath;
}

const BINARY_STL_HEADER_BYTES = 84;
const BINARY_STL_TRIANGLE_BYTES = 50;

/**
 * The triangle count a binary STL declares, when the file length agrees with
 * it; null for anything else (ASCII STL, another format, unreadable). The same
 * rule as `_binary_stl_triangle_count` of `orient.py`.
 * @param {string} filePath File to read (84 bytes at most).
 * @returns {Promise<number|null>} Declared triangle count or null.
 */
async function binaryStlTriangleCount(filePath) {
    let handle;
    try {
        handle = await fs.open(filePath, 'r');
        const { size } = await handle.stat();
        if (size < BINARY_STL_HEADER_BYTES) return null;
        const header = Buffer.alloc(BINARY_STL_HEADER_BYTES);
        const { bytesRead } = await handle.read(header, 0, BINARY_STL_HEADER_BYTES, 0);
        if (bytesRead !== BINARY_STL_HEADER_BYTES) return null;
        const count = header.readUInt32LE(80);
        return size === BINARY_STL_HEADER_BYTES + count * BINARY_STL_TRIANGLE_BYTES ? count : null;
    } catch {
        return null;
    } finally {
        await handle?.close().catch(() => {});
    }
}

/**
 * 3.11.0: a reference pose whose binary header declares another triangle count
 * than the submitted binary STL is the refusal `orient.py` reaches from the
 * same two headers (`ORIENTATION_REFERENCE_MISMATCH`, exit 3) before it loads
 * any mesh. Decided here, that refusal no longer costs a Python start; every
 * other case (an ASCII or unreadable file, equal counts) still goes to the
 * helper, which keeps its own check.
 * @param {string} processableFile Submitted STL.
 * @param {string} referencePose Exported reference STL.
 * @returns {Promise<Error|null>} The refusal the helper would raise, or null.
 */
async function referencePoseHeaderMismatch(processableFile, referencePose) {
    const declared = await binaryStlTriangleCount(processableFile);
    if (declared === null) return null;
    const reference = await binaryStlTriangleCount(referencePose);
    if (reference === null || reference === declared) return null;
    const marker = `${REFERENCE_POSE_MISMATCH_MARKER}|reference triangle count differs from the submitted mesh`;
    return Object.assign(new Error('The reference pose declares another triangle count than the submitted mesh.'),
        { code: REFERENCE_POSE_MISMATCH_MARKER, stdout: `${marker}\n`, stderr: `${marker}\n` });
}

function emitReferencePoseFallback(emit, error, technology) {
    try {
        emit('orientation.reference_fallback', {
            audience: 'slice',
            outcome: 'heuristic',
            error_code: classifyReferencePoseFailure(error),
            extra: { reason: 'auto', technology, native_kind: 'bambu' }
        });
    } catch {
        // Telemetry can never alter the orientation contract.
    }
}

async function discardPartialOrientation(orientedStlPath, metadataPath) {
    await Promise.all([orientedStlPath, metadataPath].map((target) => fs.rm(target, { force: true })));
}

/**
 * Classify why the orientation helper could not produce a trusted result.
 * Only a bounded class is returned; messages, paths, and output are never
 * forwarded to telemetry.
 * @param {unknown} error Failure raised while running or reading the helper.
 * @returns {string} Bounded failure class.
 */
function classifyOrientationFailure(error) {
    if (error === null || error === undefined) return 'ORIENTATION_OUTPUT_MISSING';
    if (error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError') return 'ORIENTATION_HELPER_TIMEOUT';
    if (error?.code === 'NATIVE_OUTPUT_OVERFLOW') return 'ORIENTATION_HELPER_OUTPUT_OVERFLOW';
    if (error?.code === 'ENOENT') return 'ORIENTATION_OUTPUT_MISSING';
    if (error?.code === 'ORIENTATION_METADATA_INVALID' || /orientation metadata/i.test(String(error?.message || ''))) {
        return 'ORIENTATION_METADATA_INVALID';
    }
    return 'ORIENTATION_HELPER_FAILED';
}

/**
 * Convert supported non-STL inputs to STL for downstream slicing.
 * @param {string} processableFile Source file path.
 * @param {{assertContainedPath(candidatePath: string): string}} workspace Owning workspace.
 * @returns {Promise<string>} Final STL-compatible file path.
 */
async function convertInputToStl(processableFile, workspace, signal, options = {}) {
    throwIfAborted(signal);
    const currentExt = path.extname(processableFile).toLowerCase();
    let finalStlPath = processableFile;

    if (['.obj', '.3mf', '.ply'].includes(currentExt)) {
        if (currentExt === '.3mf') {
            await inspectThreeMfArchive(workspace.assertContainedPath(processableFile));
            if (options.strictBambu) {
                let scopeResult;
                try {
                    scopeResult = await runCommand(PYTHON_EXECUTABLE,
                        [resolvePythonHelper('inspect_mesh.py'), '--3mf-scope', processableFile],
                        { signal, ...HELPER_COMMAND_OPTIONS });
                } catch (error) {
                    if (/INVALID_SOURCE_GEOMETRY\|ambiguous_scope/.test(error?.stderr || '')) throw ambiguousScope();
                    throw error;
                }
                if (typeof options.onThreeMfScope === 'function') options.onThreeMfScope(parseThreeMfScope(scopeResult.stdout));
            }
            throwIfAborted(signal);
        }
        finalStlPath = resolveConvertedPath(processableFile, workspace);
        await runCommand(
            PYTHON_EXECUTABLE,
            [resolvePythonHelper('mesh2stl.py'), processableFile, finalStlPath],
            { signal, ...HELPER_COMMAND_OPTIONS }
        );
        throwIfAborted(signal);
        if (!await isRegularNonSymlink(finalStlPath)) throw new Error('Converter did not produce a safe STL file.');
        return finalStlPath;
    }

    if (EXTENSIONS.cad.includes(currentExt)) {
        finalStlPath = resolveConvertedPath(processableFile, workspace);
        await runCommand(
            PYTHON_EXECUTABLE,
            [resolvePythonHelper('cad2stl.py'), processableFile, finalStlPath],
            { signal, ...HELPER_COMMAND_OPTIONS }
        );
        throwIfAborted(signal);
        if (!await isRegularNonSymlink(finalStlPath)) throw new Error('Converter did not produce a safe STL file.');
        return finalStlPath;
    }

    return finalStlPath;
}

/**
 * Resolve the converter output beside a contained request-owned source.
 * @param {string} processableFile Source file path.
 * @param {{assertContainedPath(candidatePath: string): string}} workspace Owning workspace.
 * @returns {string} Contained STL output path.
 */
function resolveConvertedPath(processableFile, workspace) {
    workspace.assertContainedPath(processableFile);
    return workspace.assertContainedPath(`${processableFile}.stl`);
}

/**
 * Resolve the orientation output beside a contained STL source.
 * @param {string} processableFile Source STL path.
 * @param {{assertContainedPath(candidatePath: string): string}} workspace Owning workspace.
 * @returns {string} Contained orientation output path.
 */
function resolveOrientedPath(processableFile, workspace) {
    workspace.assertContainedPath(processableFile);
    return workspace.assertContainedPath(processableFile.replace(/\.stl$/i, '_oriented.stl'));
}

function resolveOrientationMetadataPath(orientedStlPath, workspace) {
    workspace.assertContainedPath(orientedStlPath);
    return workspace.assertContainedPath(`${orientedStlPath}.orientation.json`);
}

async function isRegularNonSymlink(filePath) {
    try {
        const stats = await fs.lstat(filePath);
        return stats.isFile() && !stats.isSymbolicLink();
    } catch (error_) {
        if (error_?.code === 'ENOENT') return false;
        throw error_;
    }
}

async function readOrientationMetadata(metadataPath, expectedMode, workspace) {
    const safePath = workspace.assertContainedPath(metadataPath);
    const pathStat = await fs.lstat(safePath);
    if (
        !pathStat.isFile()
        || pathStat.isSymbolicLink()
        || pathStat.size <= 0
        || pathStat.size > MAX_ORIENTATION_METADATA_BYTES
    ) throw new Error('Orientation metadata file is unsafe or oversized.');
    if (workspace.assertContainedPath(await fs.realpath(safePath)) !== safePath) {
        throw new Error('Orientation metadata failed canonical containment.');
    }

    const handle = await fs.open(safePath, 'r');
    try {
        const openedStat = await handle.stat();
        if (
            !openedStat.isFile()
            || openedStat.dev !== pathStat.dev
            || openedStat.ino !== pathStat.ino
            || openedStat.size !== pathStat.size
        ) {
            throw new Error('Orientation metadata changed before reading.');
        }
        const content = await handle.readFile({ encoding: 'utf8' });
        if (Buffer.byteLength(content, 'utf8') > MAX_ORIENTATION_METADATA_BYTES) {
            throw new Error('Orientation metadata exceeds the allowed size.');
        }
        const finalStat = await handle.stat();
        if (
            finalStat.dev !== openedStat.dev
            || finalStat.ino !== openedStat.ino
            || finalStat.size !== openedStat.size
        ) throw new Error('Orientation metadata changed while reading.');
        return parseOrientationMetadata(JSON.parse(content), expectedMode);
    } finally {
        await handle.close();
    }
}

/**
 * Run the orientation helper once. With a reference pose the helper applies
 * that pose's rotation to the submitted geometry; without one it selects a
 * stable pose itself (or preserves the submitted pose).
 * @param {string} processableFile STL input path.
 * @param {string} orientedStlPath Contained oriented output path.
 * @param {'FDM'|'SLA'} technology Active technology mode.
 * @param {'auto'|'preserve'} orientationMode Requested orientation policy.
 * @param {string} metadataPath Contained metadata output path.
 * @param {string|null} referencePose Contained reference STL, or null for the heuristic.
 * @param {AbortSignal} [signal] Request cancellation signal.
 * @returns {Promise<void>} Resolves when the helper exited successfully.
 */
async function runOrientationHelper(processableFile, orientedStlPath, technology, orientationMode, metadataPath, referencePose, signal) {
    await runCommand(
        PYTHON_EXECUTABLE,
        [
            resolvePythonHelper('orient.py'),
            processableFile,
            orientedStlPath,
            technology,
            orientationMode,
            metadataPath,
            ...(referencePose === null ? [] : [referencePose])
        ],
        { signal, ...HELPER_COMMAND_OPTIONS }
    );
}

/**
 * Attempt orientation optimization and fall back to original file on failure.
 *
 * On the Bambu FDM path the automatic pose is the one Bambu Studio's own
 * orienter chooses (`produceReferencePose`); when that export is unavailable,
 * or the helper refuses it as not being this mesh, the stable-pose heuristic
 * runs instead and one bounded `orientation.reference_fallback` event records
 * the degradation. The final fallback keeps the submitted geometry untouched
 * and reports an honest outcome (`preserved` for preserve mode,
 * `fallback_unmodified` for auto). Every such fallback also emits one bounded
 * `orientation.fallback` event carrying only the failure class, never helper
 * output or paths.
 * @param {string} processableFile STL input path.
 * @param {'FDM'|'SLA'} technology Active technology mode.
 * @param {'auto'|'preserve'} orientationMode Requested orientation policy.
 * @param {{assertContainedPath(candidatePath: string): string}} workspace Owning workspace.
 * @param {AbortSignal} [signal] Request cancellation signal.
 * @param {{emitEvent?: Function, engine?: string}} [options] Injectable telemetry seam and the request's engine.
 * @returns {Promise<{processableFile: string, orientation: Readonly<Record<string, unknown>>}>} Oriented candidate and trusted metadata.
 */
async function tryOptimizeOrientation(processableFile, technology, orientationMode, workspace, signal, options = {}) {
    throwIfAborted(signal);
    const orientedStlPath = resolveOrientedPath(processableFile, workspace);
    const metadataPath = resolveOrientationMetadataPath(orientedStlPath, workspace);
    const emit = options.emitEvent || emitEvent;
    let failure = null;

    try {
        let referencePose = null;
        if (usesReferencePose(technology, orientationMode, options.engine)) {
            try {
                referencePose = await produceReferencePose(processableFile, workspace, signal);
            } catch (referenceError) {
                if (isAbortError(referenceError, signal)) throw referenceError;
                emitReferencePoseFallback(emit, referenceError, technology);
            }
        }
        if (referencePose !== null) {
            const mismatch = await referencePoseHeaderMismatch(processableFile, referencePose);
            if (mismatch !== null) {
                throwIfAborted(signal);
                emitReferencePoseFallback(emit, mismatch, technology);
                referencePose = null;
            }
        }
        try {
            await runOrientationHelper(processableFile, orientedStlPath, technology, orientationMode, metadataPath, referencePose, signal);
        } catch (helperError) {
            if (referencePose === null || isAbortError(helperError, signal)) throw helperError;
            emitReferencePoseFallback(emit, helperError, technology);
            await discardPartialOrientation(orientedStlPath, metadataPath);
            await runOrientationHelper(processableFile, orientedStlPath, technology, orientationMode, metadataPath, null, signal);
        }
        throwIfAborted(signal);
        if (await isRegularNonSymlink(orientedStlPath)) {
            const orientation = await readOrientationMetadata(metadataPath, orientationMode, workspace);
            return {
                processableFile: orientation.outcome === 'fallback_unmodified'
                    ? processableFile
                    : orientedStlPath,
                orientation
            };
        }
    } catch (error_) {
        if (isAbortError(error_, signal)) {
            throwIfAborted(signal);
            throw error_;
        }
        failure = error_;
    }

    const fallbackOutcome = orientationMode === 'preserve'
        ? 'preserved'
        : 'fallback_unmodified';
    try {
        emit('orientation.fallback', {
            audience: 'slice',
            outcome: fallbackOutcome,
            error_code: classifyOrientationFailure(failure),
            extra: { reason: orientationMode, technology }
        });
    } catch {
        // Telemetry can never alter the fallback contract.
    }
    return {
        processableFile,
        orientation: createOrientationState(
            orientationMode,
            fallbackOutcome,
            identityRotationMatrix()
        )
    };
}

module.exports = {
    REFERENCE_POSE_ARGS,
    binaryStlTriangleCount,
    classifyOrientationFailure,
    classifyReferencePoseFailure,
    convertInputToStl,
    tryOptimizeOrientation,
    usesReferencePose,
    resolveReferencePoseDirectory,
    resolveConvertedPath,
    resolveOrientedPath,
    resolveOrientationMetadataPath,
    readOrientationMetadata
};
