import { ethers } from "ethers";
import { evmToTronAddress } from "../util/common";

function isNumberOrBigNumber(value: any) {
  return typeof value === 'bigint' || typeof value === "number"
}

function stringifyBigNumbers(result: any): any {
  if (result === null || result === undefined) return result
  if (Array.isArray(result)) {
    const len = result.length
    const final: any = new Array(len)
    for (let i = 0; i < len; i++) {
      const val = result[i]
      if (isNumberOrBigNumber(val)) final[i] = val.toString()
      else if (val !== null && typeof val === "object") final[i] = stringifyBigNumbers(val)
      else final[i] = val
    }
    return final
  }
  const final: any = {}
  const keys = Object.keys(result)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    const val = result[key]
    if (isNumberOrBigNumber(val)) final[key] = val.toString()
    else if (val !== null && typeof val === "object") final[key] = stringifyBigNumbers(val)
    else final[key] = val
  }
  return final
}

export default function (results: ethers.Result, { functionABI, chain }: { functionABI?: ethers.FunctionFragment, chain?: string } = {}) {
  if (typeof results === "string" || typeof results === "boolean")
    return results

  if (isNumberOrBigNumber(results))
    return results.toString();

  // fast path for single non-tuple output (uint256, address, string, bool, bytes32, address[], etc.)
  if (Array.isArray(results) && results.length === 1) {
    const outputs = functionABI?.outputs
    const outDef = outputs && outputs.length === 1 ? outputs[0] : undefined
    if (!outDef || (outDef.type !== "tuple" && outDef.type !== "tuple[]")) {
      let val = results[0]
      if (isNumberOrBigNumber(val)) return val.toString()
      if (chain === 'tron' && outDef?.type === 'address' && typeof val === 'string') return evmToTronAddress(val)
      if (val !== null && typeof val === "object") return stringifyBigNumbers(val)
      return val
    }
  }

  const response = stringifyBigNumbers(results)

  if (functionABI && functionABI.outputs) {
    const outputs = functionABI.outputs
    for (let i = 0; i < outputs.length; i++) {
      const componentDefinition = outputs[i]
      setComponentDetails(response[i], componentDefinition, chain)
      setNameAndTranformAddress(response, componentDefinition, chain, i)
    }
  }

  if (Array.isArray(response) && response.length === 1)
    return response[0]

  return response;
}

function setComponentDetails(component: any, componentDefinition: any, chain?: string) {
  if (componentDefinition.type === "tuple[]") {
    const definitions = componentDefinition.components || componentDefinition.arrayChildren.components
    for (let j = 0; j < component.length; j++) {
      setDetails(component[j], definitions, chain)
    }
    return
  }

  if (componentDefinition.type === "tuple") {
    const definitions = componentDefinition.components || componentDefinition.arrayChildren.components
    setDetails(component, definitions, chain)
  }
}

function setDetails(value: any, definitions: any[], chain?: string) {
  for (let i = 0; i < definitions.length; i++) {
    const def = definitions[i]
    setComponentDetails(value[i], def, chain)
    setNameAndTranformAddress(value, def, chain, i)
  }
}

function setNameAndTranformAddress(response: any, componentDefinition: any, chain: string | undefined, index: number) {
  if (chain === 'tron' && componentDefinition.type === 'address') {
    response[index] = evmToTronAddress(response[index])
  }

  if (componentDefinition?.name)
    response[componentDefinition.name] = response[index]
}