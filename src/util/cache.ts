import { debugLog } from "./debugLog";
import { storeR2JSONString, getR2JSONString, } from "./r2";
import { constants, brotliCompress, brotliDecompress } from "zlib";
import { promisify } from 'util';
import { getEnvCacheFolder } from "./env";
import { fetchJson, formError, getHash, postJson } from "./common";

const brotliOptions = {
  params: {
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
    [constants.BROTLI_PARAM_QUALITY]: 6,
  }
}

const brotliCompressAsync = promisify(brotliCompress)
const brotliDecompressAsync = promisify(brotliDecompress)

function zipAsync(data: string) {
  return brotliCompressAsync(data, brotliOptions)
}

function unzipAsync(data: Buffer) {
  return brotliDecompressAsync(data as any).then(r => r.toString())
}

function isEmptyObject(obj: any): boolean {
  if (!obj || typeof obj !== 'object') return false
  for (const _ in obj) return false
  return true
}

const _fs = require('fs');
const fs = _fs.promises;
const path = require('path');

const foldersCreated: {
  [key: string]: boolean
} = {}

export const currentVersion = 'zlib-1.0'

function getCacheRootFolder() {
  const defaultCacheRootFolder = path.join(__dirname, 'local_cache')
  return path.join(getEnvCacheFolder(defaultCacheRootFolder), currentVersion)
}

function getFilePath(file: string) {
  return path.join(getCacheRootFolder(), file);
}

async function createSubPath(folderPath: string) {
  if (foldersCreated[folderPath]) return;
  try {
    await fs.mkdir(folderPath, { recursive: true });
    foldersCreated[folderPath] = true;
  } catch (error) {
    // sdk.log('Error creating folder path:', error)
  }
}

const ONE_DAY_IN_MS = 1000 * 60 * 60 * 24

export async function readCache(file: string, options: ReadCacheOptions = {}): Promise<any> {
  if (options.skipCompression)
    file = `${file}-uncompressed`

  try {
    const data = await readFile()
    return await parseCache(data, options)
  } catch (error) {
    // debugLog('Error reading cache:', error)
    if (options.throwErrorOnFail) throw error
    return {}
  }


  async function readFile() {
    if (options.readFromR2Cache) return readDataFromR2(new Error('Read from R2 cache'))
    try {
      const data = await readDataFromLocal()
      return data
    } catch (error) {
      // debugLog('Error reading cache:', error)
      return readDataFromR2(error)
    }
  }

  async function readDataFromLocal() {
    const filePath = getFilePath(file)
    if (options.checkIfRecent) {
      const stats = await fs.stat(filePath)
      if (Date.now() - stats.mtimeMs > ONE_DAY_IN_MS)
        throw new Error('File too old, read from R2 instead')
    }

    const data = await fs.readFile(filePath)
    return data
  }

  async function readDataFromR2(localError: unknown) {
    if (options.skipR2Cache) {
      if (options.throwErrorOnFail) throw localError
      return;
    }
    try {
      const r2Data = await getR2JSONString(currentVersion + '/' + file, { throwErrorOnFail: (options.readFromR2Cache || options.throwErrorOnFail) ?? false, private: options.private })

      if (!r2Data) throw new Error('Empty R2 cache: ' + file)

      // decode base64 to raw brotli bytes before local backfill so subsequent local reads skip base64 fallback
      const localData = (!options.skipCompression && typeof r2Data === 'string') ? Buffer.from(r2Data, 'base64') : r2Data
      // `file` already carries the `-uncompressed` suffix (added above), so omit skipCompression here to avoid writeCache appending it again
      // a failed local backfill must not fail the read, so throwErrorOnFail is not passed on
      await writeCache(file, localData, { alreadyCompressed: true, skipR2CacheWrite: true })
      return localData
    } catch (error) {

      if (options.readFromR2Cache) {
        // if we were forced to read from R2 cache, try reading from local cache if R2 fails
        try {
           const data = await readDataFromLocal()
           return data
        } catch (_e) {}
      }

      if (options.throwErrorOnFail) throw error
      return {}
    }
  }
}

interface WriteCacheOptions {
  skipR2CacheWrite?: boolean,
  alreadyCompressed?: boolean
  skipCompression?: boolean // if true, data will not be compressed before writing to cache, more suited for local cache, it is faster but takes more space
  private?: boolean // if true, write to the private R2 bucket instead of the public one
  throwErrorOnFail?: boolean // if true, reject when the data was not written (including data too small to cache) instead of failing silently
}

interface ReadCacheOptions {
  checkIfRecent?: boolean, // if the file is older than a day, read from R2 cache
  readFromR2Cache?: boolean,
  skipR2Cache?: boolean,
  skipCompression?: boolean // if true, data will not be decompressed after reading from cache
  private?: boolean // if true, read from the private R2 bucket instead of the public one
  throwErrorOnFail?: boolean // if true, reject when no data could be read (missing file included) instead of returning {}
}

export async function writeCache(file: string, data: any, options: WriteCacheOptions = {}): Promise<string | undefined> {

  try {
    if (!data || (typeof data === 'string' && data.length < 20)) {
      if (options.throwErrorOnFail) throw new Error('Data too small to cache: ' + file)
      debugLog('Data too small to cache: ', file);
      return;
    }

    if (!options.alreadyCompressed && !options.skipCompression && isSameData(data, await readCache(file, { skipR2Cache: true }))) return;

    const fileData = options.alreadyCompressed ? data : await compressCache(data, options)

    if (fileData.length < 20) {
      if (options.throwErrorOnFail) throw new Error('Data too small to cache: ' + file)
      debugLog('Data too small to cache: ', file);
      return;
    }

    if (options.skipCompression)
      file = `${file}-uncompressed`

    const filePath = getFilePath(file)
    try {
      await createSubPath(path.dirname(filePath))
      await fs.writeFile(filePath, fileData)
    } catch (localErr) {
      if (options.skipR2CacheWrite) throw localErr
      debugLog('Local cache write failed, continuing with R2 upload:', localErr)
    }
    if (!options.skipR2CacheWrite) {
      await storeR2JSONString(currentVersion + '/' + file, fileData, { private: options.private })
    }

    return fileData
  } catch (error) {
    if (options.throwErrorOnFail) throw error
    if (isEmptyObject(data)) return;

    debugLog('Error writing cache:', error)
  }
}

export async function parseCache(dataString: string | Buffer, options: ReadCacheOptions = {}) {
  if (options.skipCompression) {
    const str = typeof dataString === 'string' ? dataString : dataString.toString('utf8')
    return JSON.parse(str).llamaWrapped
  }

  let decompressed: string
  if (typeof dataString === 'string') {
    decompressed = await unzipAsync(Buffer.from(dataString, 'base64'))
  } else {
    try {
      decompressed = await unzipAsync(dataString)
    } catch (e) {
      decompressed = await unzipAsync(Buffer.from(dataString.toString('utf8'), 'base64'))
    }
  }
  return JSON.parse(decompressed).llamaWrapped
}

export async function compressCache(data: any, options: WriteCacheOptions = {}) {
  const dataString = JSON.stringify({ version: currentVersion, llamaWrapped: data })

  if (options.skipCompression)
    return dataString

  const comressedCache = await zipAsync(dataString)
  return comressedCache
}

function isSameData(data1: any, data2: any) {
  return JSON.stringify(data1) === JSON.stringify(data2)
}

export const ONE_WEEK = 1000 * 60 * 60 * 24 * 7

export function getTempLocalCache({ file, defaultData = {}, clearAfter = ONE_WEEK, returnWithSaveFunction = false }: { file: string, defaultData?: any, clearAfter?: number, returnWithSaveFunction?: boolean }): any | ({ data: any, saveCacheFile: () => void }) {
  const now = Math.floor(Date.now() / 1e3)
  let emptyFile = { created: now, data: defaultData }
  let fileData = emptyFile
  const filePath = getFilePath(file)
  let saveCacheFlag = false  // to ensure that we save only once on exit
  createSubPath(path.dirname(filePath)) // create folder if not exists, this is async but we don't care
  try {
    const data = _fs.readFileSync(filePath)
    fileData = JSON.parse(data.toString())
    if ((now - fileData.created) * 1e3 > clearAfter)
      fileData = emptyFile // clear cache
  } catch (error) { }

  // save cache on exit
  process.on('exit', _save);
  process.on('SIGTERM', _save)
  process.on('SIGINT', _save)

  let isSavingAsync = false

  if (returnWithSaveFunction) {
    return {
      data: fileData.data,
      saveCacheFile: saveCacheAsync
    }
  }

  return fileData.data

  function serializeCache() {
    return JSON.stringify(fileData, (_key, value) => value instanceof Promise ? undefined : value)
  }

  function _save() {
    saveCacheSync();
  }

  function saveCacheSync() {
    if (saveCacheFlag) return;
    saveCacheFlag = true;

    try {
      // debugLog('Saving cache to file:', filePath)
      _fs.writeFileSync(filePath, serializeCache())
    } catch (error) {
      try { debugLog('Error saving cache:', error?.toString()) }
      catch (error) { }
    }
  }

  function saveCacheAsync() {
    if (isSavingAsync) return;
    isSavingAsync = true;
    createSubPath(path.dirname(filePath))
      .then(() => fs.writeFile(filePath, serializeCache()))
      .catch((error: any) => {
        try { debugLog('Error saving cache:', error?.toString()) }
        catch (_e) { }
      })
      .finally(() => { isSavingAsync = false })
  }
}

// this removes data only from the file cache, not from the R2 cache
export async function deleteCache(file: string) {
  const filePath = getFilePath(file)
  await fs.unlink(filePath).catch(() => {
    // ignore errors
  })
}

export async function readExpiringJsonCache(file: string): Promise<any> {
  const options: ReadCacheOptions = { readFromR2Cache: false, skipR2Cache: true, skipCompression: true }
  file = 'expiring/' + file
  const data = await readCache(file, options)
  if (!data || isEmptyObject(data)) return null
  if (data.expiryTimestamp < (Date.now() / 1e3)) {
    await deleteCache(`${file}-uncompressed`)
    return null
  }
  return data.data
}

export async function writeExpiringJsonCache(file: string, data: any, {
  expireAfter = 60 * 60 * 24, // cache for 1 day by default
  expiryTimestamp,
}: { expireAfter?: number, expiryTimestamp?: number } = {}): Promise<void> {
  file = 'expiring/' + file
  if (!expiryTimestamp) expiryTimestamp = Math.floor(Date.now() / 1e3) + expireAfter
  const options: WriteCacheOptions = { skipR2CacheWrite: true, skipCompression: true }
  await writeCache(file, { data, expiryTimestamp }, options)
}

export async function cachedFetch({
  key,
  endpoint,
  postData,
  fetcher,
  fetchOptions,
  errorOnNoCache = true,
  cacheMaxAge = 0,
  writeCacheOptions = {
    skipCompression: true,
    skipR2CacheWrite: true,
  },
  readCacheOptions = {
    skipCompression: true,
    skipR2Cache: true,
  },
}: {
  key: string,
  endpoint?: string,
  postData?: any,
  fetcher?: () => Promise<any>,
  fetchOptions?: any,  // axios fetch options
  errorOnNoCache?: boolean,
  cacheMaxAge?: number, // max age in ms before refetching, set to 0 to always refetch
  writeCacheOptions?: WriteCacheOptions,
  readCacheOptions?: ReadCacheOptions
}) {

  if (!key) {
    if (!endpoint || postData || fetcher) throw new Error('Key is required for cachedFetch')
    key = getHash(endpoint)
  }

  const fileKey = 'cached-fetch/' + key

  // check local cache first
  if (cacheMaxAge > 0) {
    try {
      const filePath = getFilePath(readCacheOptions.skipCompression ? `${fileKey}-uncompressed` : fileKey)
      const stats = await fs.stat(filePath)
      if (Date.now() - stats.mtimeMs < cacheMaxAge) {
        const cachedData = await readCache(fileKey, readCacheOptions)
        if (cachedData && !isEmptyObject(cachedData)) return cachedData
      }
    } catch (error) {
      // cache miss or stat error, proceed to fetch
    }
  }

  let data: any
  try {

    if (fetcher) data = await fetcher()
    else {
      if (!endpoint) throw new Error('Either fetcher or endpoint is required for cachedFetch')
      if (postData) data = await postJson(endpoint, postData, fetchOptions)
      else data = await fetchJson(endpoint, fetchOptions)
    }

  } catch (error) {

    const errorMessage = formError(error).message
    debugLog('Error in cachedFetch:', errorMessage)

    // if fetch fails, read from cache (regardless of age)
    // read in throw mode so a missing cache can be told apart from a cached empty value
    try {
      return await readCache(fileKey, { ...readCacheOptions, throwErrorOnFail: true })
    } catch (cacheError) {
      if (errorOnNoCache) throw new Error('Fetch failed and no cache available: ' + errorMessage)
      if (readCacheOptions.throwErrorOnFail) throw cacheError
      return {}
    }
  }

  // outside the try above: a failed cache write (with throwErrorOnFail) must not be mistaken for a failed fetch
  await writeCache(fileKey, data, writeCacheOptions)
  return data

}