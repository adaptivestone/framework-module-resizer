// Local filesystem driver. Each persisted ref identifies both a relative path and its root.
import {
  mkdir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { DriverContext } from '../contracts/drivers.ts';
import {
  ResizeStorage,
  type StorageDownloadOptions,
} from '../contracts/storage.ts';
import {
  ResizeConfigError,
  ResizeMediaError,
  ResizeSecurityError,
  ResizeStorageError,
} from '../errors.ts';
import { invalidConfigValue, stringValue } from '../helpers/configSection.ts';
import type { LocalStorageConfig, StorageRef } from '../types.d.ts';
import { validateLogicalKey, validateNamespace } from './placement.ts';

export interface LocalFsStorageOptions {
  rootDir: string;
  privateRootDir?: string;
  publicBaseUrl: string;
}

interface LocalFsStorageRef {
  path: string;
  visibility: 'public' | 'private';
  namespace?: string;
}

/** True when `path` is `root` itself or below it. Both are absolute. */
function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveInsideRoot(rootDir: string, path: string): string {
  const root = resolve(rootDir);
  const abs = resolve(root, path);
  if (abs === root || !isWithin(root, abs)) {
    throw new ResizeSecurityError('resize fs: path escapes rootDir', {
      code: 'RESIZE_FS_PATH_TRAVERSAL',
    });
  }
  return abs;
}

/** Check the actual target after symlinks are resolved, not just its lexical path. */
async function assertRealPathInsideRoot(
  rootDir: string,
  path: string,
): Promise<void> {
  const root = await realpath(rootDir);
  const target = await realpath(path);
  if (!isWithin(root, target)) {
    throw new ResizeSecurityError('resize fs: resolved path escapes rootDir', {
      code: 'RESIZE_FS_PATH_TRAVERSAL',
    });
  }
}

/**
 * An empty root resolves to the working directory: `rootDir: ''` put previews there and originals in
 * `<cwd>-private`, and `privateRootDir: ''` put private originals there. A whitespace-only root makes
 * a folder of that name, which the scaffold's `/var/` rule does not cover. `'.'` asks for the working
 * directory on purpose.
 */
const isRoot = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

/** The root `name` a constructor was given. */
function assertRoot(name: string, value: unknown): void {
  if (!isRoot(value)) {
    throw new ResizeConfigError(
      `resize fs: ${name} must be a non-empty string`,
      {
        code: 'RESIZE_CONFIG_INVALID',
      },
    );
  }
}

/** The root at `path` of the config `where`. */
function configRoot(value: unknown, path: string, where: string): string {
  if (!isRoot(value)) {
    throw invalidConfigValue(path, where, 'a non-empty string');
  }
  return value;
}

export class LocalFsStorage extends ResizeStorage {
  readonly #rootDir: string;
  readonly #privateRootDir: string;
  readonly #publicBaseUrl: string;

  constructor(opts: LocalFsStorageOptions) {
    super();
    assertRoot('rootDir', opts.rootDir);
    // Left out or null takes the default.
    if (opts.privateRootDir != null) {
      assertRoot('privateRootDir', opts.privateRootDir);
    }
    this.#rootDir = resolve(opts.rootDir);
    this.#privateRootDir = resolve(
      opts.privateRootDir ?? `${this.#rootDir}-private`,
    );
    if (isWithin(this.#rootDir, this.#privateRootDir)) {
      throw new ResizeSecurityError(
        'resize fs: privateRootDir must be outside the public rootDir',
        { code: 'RESIZE_FS_PRIVATE_ROOT_PUBLIC' },
      );
    }
    this.#publicBaseUrl = opts.publicBaseUrl;
  }

  /**
   * The storage of a config's `storage` section (driver 'local'). Only this driver's keys are read:
   * an environment file that switched the driver leaves the other driver's keys (e.g. bucketPublic)
   * in the merged section. A missing key, or a key of the wrong type, is RESIZE_CONFIG_INVALID
   * naming `ctx.where`. '' is allowed only for `publicBaseUrl`, where it gives root-relative URLs.
   */
  static fromConfig(
    section: LocalStorageConfig,
    ctx: DriverContext,
  ): LocalFsStorage {
    const { where } = ctx;
    const rootDir = configRoot(section.rootDir, 'storage.rootDir', where);
    const publicBaseUrl = stringValue(
      section.publicBaseUrl,
      'storage.publicBaseUrl',
      where,
    );
    const privateRootDir =
      section.privateRootDir === undefined
        ? undefined
        : configRoot(section.privateRootDir, 'storage.privateRootDir', where);
    return new LocalFsStorage({
      rootDir,
      publicBaseUrl,
      ...(privateRootDir === undefined ? {} : { privateRootDir }),
    });
  }

  #ref(value: StorageRef): LocalFsStorageRef {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ResizeSecurityError('resize fs: invalid storage ref', {
        code: 'RESIZE_FS_REF_INVALID',
      });
    }
    const ref = value as Record<string, unknown>;
    if (
      typeof ref.path !== 'string' ||
      (ref.visibility !== 'public' && ref.visibility !== 'private')
    ) {
      throw new ResizeSecurityError('resize fs: invalid storage ref', {
        code: 'RESIZE_FS_REF_INVALID',
      });
    }
    validateLogicalKey(ref.path);
    const namespace = validateNamespace(ref.namespace);
    if (namespace && !ref.path.startsWith(`${namespace}/`)) {
      throw new ResizeSecurityError(
        'resize fs: namespace does not match path',
        {
          code: 'RESIZE_FS_REF_INVALID',
        },
      );
    }
    resolveInsideRoot(
      ref.visibility === 'private' ? this.#privateRootDir : this.#rootDir,
      ref.path,
    );
    return ref as unknown as LocalFsStorageRef;
  }

  async download(
    ref: StorageRef,
    opts?: StorageDownloadOptions,
  ): Promise<Buffer> {
    const parsed = this.#ref(ref);
    const root =
      parsed.visibility === 'private' ? this.#privateRootDir : this.#rootDir;
    const abs = resolveInsideRoot(root, parsed.path);
    try {
      await assertRealPathInsideRoot(root, abs);
      if (opts?.maxBytes !== undefined) {
        const { size } = await stat(abs);
        if (size > opts.maxBytes) {
          throw new ResizeMediaError(
            `resize fs: object is ${size} bytes, over the ${opts.maxBytes} byte limit (limits.sourceBytes)`,
            { code: 'RESIZE_SOURCE_TOO_LARGE', retryable: false },
          );
        }
      }
      return await readFile(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new ResizeStorageError(
          `resize fs: object not found: ${parsed.path}`,
          { code: 'RESIZE_STORAGE_NOT_FOUND', cause: err },
        );
      }
      throw err;
    }
  }

  /**
   * The checks of `download`, then unlink: a refused ref deletes nothing, and a missing object is
   * success.
   */
  async delete(ref: StorageRef): Promise<void> {
    const parsed = this.#ref(ref);
    const root =
      parsed.visibility === 'private' ? this.#privateRootDir : this.#rootDir;
    const abs = resolveInsideRoot(root, parsed.path);
    try {
      await assertRealPathInsideRoot(root, abs);
      await unlink(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return;
      }
      throw err;
    }
  }

  async upload({
    key,
    body,
    visibility,
    namespace,
    parentRef,
  }: {
    key: string;
    body: Buffer | Uint8Array;
    contentType: string;
    visibility: 'public' | 'private';
    namespace?: string;
    parentRef?: StorageRef;
  }): Promise<StorageRef> {
    if (parentRef !== undefined && namespace !== undefined) {
      throw new ResizeSecurityError(
        'resize fs: namespace and parentRef conflict',
        { code: 'RESIZE_FS_HINT_CONFLICT' },
      );
    }
    if (parentRef === null) {
      throw new ResizeSecurityError('resize fs: invalid parentRef', {
        code: 'RESIZE_FS_REF_INVALID',
      });
    }
    const grouping = validateNamespace(
      parentRef === undefined ? namespace : this.#ref(parentRef).namespace,
    );
    if (visibility !== 'public' && visibility !== 'private') {
      throw new ResizeSecurityError('resize fs: invalid visibility', {
        code: 'RESIZE_FS_VISIBILITY_INVALID',
      });
    }
    const path = grouping
      ? `${grouping}/${validateLogicalKey(key)}`
      : validateLogicalKey(key);
    const root =
      visibility === 'private' ? this.#privateRootDir : this.#rootDir;
    const abs = resolveInsideRoot(root, path);
    // The public folder may be inside the private one, and the path could lead into it.
    if (visibility === 'private' && isWithin(this.#rootDir, abs)) {
      throw new ResizeSecurityError(
        `resize fs: the private file ${path} would be inside the public rootDir`,
        { code: 'RESIZE_FS_PRIVATE_ROOT_PUBLIC' },
      );
    }
    await mkdir(root, { recursive: true });
    let parent = resolve(root);
    for (const segment of path.split('/').slice(0, -1)) {
      parent = resolve(parent, segment);
      try {
        await mkdir(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }
      await assertRealPathInsideRoot(root, parent);
    }
    // Exclusive creation refuses an existing symlink leaf (and accidental collisions).
    await writeFile(abs, body, { flag: 'wx' });
    return {
      path,
      visibility,
      ...(grouping === undefined ? {} : { namespace: grouping }),
    };
  }

  publicUrl(ref: StorageRef): string {
    const parsed = this.#ref(ref);
    if (parsed.visibility !== 'public') {
      throw new ResizeSecurityError(
        'resize fs: refusing public URL for private original',
        {
          code: 'RESIZE_FS_PRIVATE_URL',
        },
      );
    }
    return `${this.#publicBaseUrl.replace(/\/+$/, '')}/${parsed.path}`;
  }
}
