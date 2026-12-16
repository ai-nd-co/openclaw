// Translate browser-context cookie operations to the native debugger API.
// Authorized agents use the same cookies as original OpenClaw, including Hub sites.
export function createHubCookiePolicy() {
  const validateCookie = (cookie) => {
    if(!cookie || typeof cookie!=="object" || Array.isArray(cookie) || typeof cookie.name!=="string" || typeof cookie.value!=="string")throw new Error("Cookie name and value must be strings");
    const fields=["name","value","url","domain","path","secure","httpOnly","sameSite","expires","priority","sameParty","sourceScheme","sourcePort","partitionKey"];
    if(Object.keys(cookie).some((key)=>!fields.includes(key)))throw new Error("Unsupported native cookie parameter");
    if(cookie.url!==undefined){
      const url=new URL(cookie.url);
      if(!["http:","https:"].includes(url.protocol))throw new Error("Cookies require an ordinary HTTP(S) URL");
    }
    if(cookie.url===undefined && cookie.domain===undefined)throw new Error("Cookie URL or domain is required");
    if(cookie.partitionKey!==undefined){
      const partition=cookie.partitionKey;
      if(!partition || typeof partition!=="object" || Array.isArray(partition) || Object.keys(partition).some((key)=>!["topLevelSite","hasCrossSiteAncestor"].includes(key)) ||
        typeof partition.topLevelSite!=="string" || (partition.hasCrossSiteAncestor!==undefined && typeof partition.hasCrossSiteAncestor!=="boolean"))throw new Error("Invalid native cookie partition key");
    }
    for(const key of ["secure","httpOnly","sameParty"])if(cookie[key]!==undefined && typeof cookie[key]!=="boolean")throw new Error(`Invalid native cookie ${key}`);
    if(cookie.path!==undefined && (typeof cookie.path!=="string" || !cookie.path.startsWith("/")))throw new Error("Cookie path must start with /");
    if(cookie.expires!==undefined && (typeof cookie.expires!=="number" || !Number.isFinite(cookie.expires)))throw new Error("Cookie expiry must be finite");
    if(cookie.sameSite!==undefined && !["Strict","Lax","None"].includes(cookie.sameSite))throw new Error("Invalid cookie sameSite");
    if(cookie.priority!==undefined && !["Low","Medium","High"].includes(cookie.priority))throw new Error("Invalid cookie priority");
    if(cookie.sourceScheme!==undefined && !["Unset","NonSecure","Secure"].includes(cookie.sourceScheme))throw new Error("Invalid cookie sourceScheme");
    if(cookie.sourcePort!==undefined && (!Number.isInteger(cookie.sourcePort)||cookie.sourcePort < -1||cookie.sourcePort>65535))throw new Error("Invalid cookie sourcePort");
  };
  return {
    prepare(method,params) {
      if(!["Storage.getCookies","Storage.setCookies","Storage.clearCookies"].includes(method))return undefined;
      if(Object.keys(params).some((key)=>method!=="Storage.setCookies" || key!=="cookies"))throw new Error("Cookie commands support only this browser's default context");
      if(method==="Storage.setCookies"){
        if(!Array.isArray(params.cookies)||params.cookies.length>10000)throw new Error("Native cookie list is invalid");
        for(const cookie of params.cookies)validateCookie(cookie);
        return {method:"Network.setCookies",params:{cookies:params.cookies}};
      }
      return {
        method:"Network.getAllCookies",params:{},
        async after(result,send,assertCurrent) {
          if(!Array.isArray(result?.cookies))throw new Error("Native browser cookie enumeration failed");
          const cookies=result.cookies;
          if(method==="Storage.clearCookies"){
            let deleted=0;
            try {
              for(const cookie of cookies){
                assertCurrent();
                // Chromium NetworkHandler::FilterCookies matches partition-key
                // presence as well as its attributes; omission deletes only the
                // unpartitioned identity, not another partition's credentials.
                await send("Network.deleteCookies",{name:cookie.name,domain:cookie.domain,path:cookie.path,
                  ...(cookie.partitionKey?{partitionKey:cookie.partitionKey}:{})});
                deleted++;
              }
              for(const key of Object.keys(result))delete result[key];
            }catch(error){throw new Error(`Cookie clearing stopped after ${deleted} of ${cookies.length} native deletions: ${error instanceof Error?error.message:String(error)}`);}
          }
        },
      };
    },
  };
}
