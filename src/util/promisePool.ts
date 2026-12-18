
import { PromisePool } from '@supercharge/promise-pool';
import { formError } from './common';

export default async function runInPromisePool(params: {
  items: any[];
  concurrency: number;
  processor: any;
  permitFailure?: boolean
  withMetadata?: boolean
}) {

  const errors: any[] = []
  const flatResults = new Array(params.items.length)
  await PromisePool
    .withConcurrency(params.concurrency)
    .for(params.items)
    .process(async (item, i, pool) => {
      try {
        if (errors.length && !params.permitFailure) {
          pool.stop()
          return
        }

        flatResults[i] = await params.processor(item, i)
      } catch (e) {
        errors.push(e)
        if (!params.permitFailure) pool.stop()
      }
    })

  if (errors.length && !params.permitFailure)
    throw formError(null, { promisePoolErrors: errors })

  if (params.withMetadata) return { results: flatResults, errors } as any

  return flatResults;
}

export { runInPromisePool }