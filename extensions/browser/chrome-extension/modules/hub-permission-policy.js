import { createSerialQueue } from "./serial-queue.js";

// Browser is not an allowed chrome.debugger domain. Implement only the exact
// per-permission settings Chrome exposes through its native extension API.
// https://developer.chrome.com/docs/extensions/reference/api/contentSettings
const SETTINGS = new Map([
  ["geolocation","location"],
  ["notifications","notifications"],
  ["camera","camera"],
  ["microphone","microphone"],
  ["clipboard-read","clipboard"],
]);
const NATIVE_SETTINGS=new Map([["granted","allow"],["denied","block"],["prompt","ask"]]);
export function createHubPermissionPolicy({contentSettings}) {
  const enqueue=createSerialQueue();
  const ownedTypes=new Set();
  const nativeSetting=(property)=>{
    const setting=contentSettings?.[property];
    if(!setting || typeof setting.set!=="function" || typeof setting.clear!=="function" || typeof setting.get!=="function") {
      throw new Error(`Website permission ${property} requires the native contentSettings API; reload the extension with its contentSettings permission`);
    }
    return setting;
  };
  const clearOwnedPermissions=(assertCurrent=()=>{})=>enqueue(async()=>{
    // clear removes only this extension's overrides, preserving Chrome's user,
    // enterprise and other-extension settings. This module owns these types.
    for(const property of SETTINGS.values()){
      const native=contentSettings?.[property];
      if(typeof native?.clear!=="function"){
        if(ownedTypes.has(property))throw new Error(`Owned website permission ${property} could not be cleared because its native API is unavailable`);
        continue;
      }
      assertCurrent();await native.clear({scope:"regular"});ownedTypes.delete(property);
    }
    return {};
  });
  return {
    clearOwnedPermissions,
    prepare(method,params) {
      if(method==="Browser.grantPermissions")throw new Error("Chrome extensions cannot implement Browser.grantPermissions and its deny-all-other-permissions semantics; use an exact supported Browser.setPermission origin/descriptor");
      if(method==="Browser.resetPermissions"){
        if(![...SETTINGS.values()].some((property)=>typeof contentSettings?.[property]?.clear==="function"))throw new Error("Website permission reset requires the native contentSettings API; reload the extension");
        if(Object.keys(params).length)throw new Error("Website permissions support only this browser's default context");
        return {execute:(assertCurrent)=>clearOwnedPermissions(assertCurrent)};
      }
      if(method!=="Browser.setPermission")return undefined;
      if(Object.keys(params).some((key)=>!["origin","permission","setting"].includes(key)))throw new Error("Unsupported native website permission parameter");
      if(typeof params.origin!=="string")throw new Error("Website permission overrides require an exact origin");
      const origin=new URL(params.origin);
      if(!["http:","https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || origin.pathname!=="/")throw new Error("Website permissions require an exact HTTP(S) origin");
      const descriptor=params.permission;
      if(!descriptor || typeof descriptor!=="object" || Array.isArray(descriptor) || Object.keys(descriptor).some((key)=>key!=="name") || !SETTINGS.has(descriptor.name))throw new Error("Chrome contentSettings cannot implement this exact permission descriptor");
      if(!NATIVE_SETTINGS.has(params.setting))throw new Error("Website permission setting must be granted, denied or prompt");
      // Explicit ports matter: contentSettings treats a missing port as '*'.
      const port=origin.port || (origin.protocol==="https:"?"443":"80");
      const primaryPattern=`${origin.protocol}//${origin.hostname}:${port}/*`;
      const property=SETTINGS.get(descriptor.name);
      const setting=NATIVE_SETTINGS.get(params.setting);
      const native=nativeSetting(property);
      return {execute:(assertCurrent)=>enqueue(async()=>{
        assertCurrent();ownedTypes.add(property);await native.set({primaryPattern,setting,scope:"regular"});
        assertCurrent();const actual=await native.get({primaryUrl:origin.origin});
        if(actual?.setting!==setting)throw new Error(`Chrome policy prevented the requested ${property} setting`);
        return {};
      })};
    },
  };
}
