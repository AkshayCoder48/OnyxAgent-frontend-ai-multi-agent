var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// cloudflare/job-manager.ts
var job_manager_exports = {};
__export(job_manager_exports, {
  appendJobEvents: () => appendJobEvents,
  callJobState: () => callJobState,
  getJobEvents: () => getJobEvents,
  getJobRecord: () => getJobRecord,
  hasProcessedQueueMessage: () => hasProcessedQueueMessage,
  markProcessedQueueMessage: () => markProcessedQueueMessage,
  saveJobRecord: () => saveJobRecord,
  streamJobEvents: () => streamJobEvents,
  transitionJobStatus: () => transitionJobStatus
});
async function callJobState(env, jobId, payload) {
  if (!env.AGENT_JOB_STATE) {
    throw new Error("AGENT_JOB_STATE Durable Object binding missing (redeploy the Worker)");
  }
  const stub = env.AGENT_JOB_STATE.get(env.AGENT_JOB_STATE.idFromName(jobId));
  const res = await stub.fetch("https://agent-job-state/", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "content-type": "application/json" }
  });
  const body = await res.json();
  if (!body.ok) {
    throw new Error(body.error ?? `Job-state DO call failed (${JSON.stringify(payload).slice(0, 80)})`);
  }
  return body.result;
}
async function streamJobEvents(env, jobId, afterSeq) {
  if (!env.AGENT_JOB_STATE) {
    throw new Error("AGENT_JOB_STATE Durable Object binding missing (redeploy the Worker)");
  }
  const stub = env.AGENT_JOB_STATE.get(env.AGENT_JOB_STATE.idFromName(jobId));
  const res = await stub.fetch("https://agent-job-state/", {
    method: "POST",
    body: JSON.stringify({ op: "sse", afterSeq }),
    headers: { "content-type": "application/json" }
  });
  if (!res.ok || !res.body) {
    throw new Error(`Job-state SSE subscription failed (HTTP ${res.status})`);
  }
  return res;
}
async function getJobRecord(env, jobId) {
  return callJobState(env, jobId, { op: "getJob" });
}
async function saveJobRecord(env, job) {
  await callJobState(env, job.jobId, { op: "saveJob", record: job });
}
async function appendJobEvents(env, job, entries) {
  if (entries.length === 0) return [];
  if (entries.length > MAX_STORED_EVENTS) entries = entries.slice(-MAX_STORED_EVENTS);
  return callJobState(env, job.jobId, {
    op: "appendEvents",
    job,
    entries
  });
}
async function getJobEvents(env, jobId, afterSeq = 0) {
  return callJobState(env, jobId, { op: "getEvents", afterSeq });
}
async function transitionJobStatus(env, job, nextStatus, patch = {}) {
  return callJobState(env, job.jobId, {
    op: "transition",
    record: job,
    nextStatus,
    patch
  });
}
async function hasProcessedQueueMessage(env, jobId, messageId) {
  const v = await callJobState(env, jobId, { op: "kvGet", key: `dedup:${messageId}` });
  return v === "1";
}
async function markProcessedQueueMessage(env, jobId, messageId) {
  await callJobState(env, jobId, {
    op: "kvPut",
    key: `dedup:${messageId}`,
    value: "1",
    ttlSeconds: 60 * 60 * 24 * 7
  });
}
var MAX_STORED_EVENTS;
var init_job_manager = __esm({
  "cloudflare/job-manager.ts"() {
    "use strict";
    MAX_STORED_EVENTS = 6e3;
  }
});

// node_modules/platform/platform.js
var require_platform = __commonJS({
  "node_modules/platform/platform.js"(exports, module) {
    (function() {
      "use strict";
      var objectTypes = {
        "function": true,
        "object": true
      };
      var root = objectTypes[typeof window] && window || this;
      var oldRoot = root;
      var freeExports = objectTypes[typeof exports] && exports;
      var freeModule = objectTypes[typeof module] && module && !module.nodeType && module;
      var freeGlobal = freeExports && freeModule && typeof global == "object" && global;
      if (freeGlobal && (freeGlobal.global === freeGlobal || freeGlobal.window === freeGlobal || freeGlobal.self === freeGlobal)) {
        root = freeGlobal;
      }
      var maxSafeInteger = Math.pow(2, 53) - 1;
      var reOpera = /\bOpera/;
      var thisBinding = this;
      var objectProto = Object.prototype;
      var hasOwnProperty = objectProto.hasOwnProperty;
      var toString = objectProto.toString;
      function capitalize(string) {
        string = String(string);
        return string.charAt(0).toUpperCase() + string.slice(1);
      }
      function cleanupOS(os2, pattern, label) {
        var data = {
          "10.0": "10",
          "6.4": "10 Technical Preview",
          "6.3": "8.1",
          "6.2": "8",
          "6.1": "Server 2008 R2 / 7",
          "6.0": "Server 2008 / Vista",
          "5.2": "Server 2003 / XP 64-bit",
          "5.1": "XP",
          "5.01": "2000 SP1",
          "5.0": "2000",
          "4.0": "NT",
          "4.90": "ME"
        };
        if (pattern && label && /^Win/i.test(os2) && !/^Windows Phone /i.test(os2) && (data = data[/[\d.]+$/.exec(os2)])) {
          os2 = "Windows " + data;
        }
        os2 = String(os2);
        if (pattern && label) {
          os2 = os2.replace(RegExp(pattern, "i"), label);
        }
        os2 = format(
          os2.replace(/ ce$/i, " CE").replace(/\bhpw/i, "web").replace(/\bMacintosh\b/, "Mac OS").replace(/_PowerPC\b/i, " OS").replace(/\b(OS X) [^ \d]+/i, "$1").replace(/\bMac (OS X)\b/, "$1").replace(/\/(\d)/, " $1").replace(/_/g, ".").replace(/(?: BePC|[ .]*fc[ \d.]+)$/i, "").replace(/\bx86\.64\b/gi, "x86_64").replace(/\b(Windows Phone) OS\b/, "$1").replace(/\b(Chrome OS \w+) [\d.]+\b/, "$1").split(" on ")[0]
        );
        return os2;
      }
      function each(object, callback) {
        var index = -1, length = object ? object.length : 0;
        if (typeof length == "number" && length > -1 && length <= maxSafeInteger) {
          while (++index < length) {
            callback(object[index], index, object);
          }
        } else {
          forOwn(object, callback);
        }
      }
      function format(string) {
        string = trim(string);
        return /^(?:webOS|i(?:OS|P))/.test(string) ? string : capitalize(string);
      }
      function forOwn(object, callback) {
        for (var key in object) {
          if (hasOwnProperty.call(object, key)) {
            callback(object[key], key, object);
          }
        }
      }
      function getClassOf(value) {
        return value == null ? capitalize(value) : toString.call(value).slice(8, -1);
      }
      function isHostType(object, property) {
        var type = object != null ? typeof object[property] : "number";
        return !/^(?:boolean|number|string|undefined)$/.test(type) && (type == "object" ? !!object[property] : true);
      }
      function qualify(string) {
        return String(string).replace(/([ -])(?!$)/g, "$1?");
      }
      function reduce(array, callback) {
        var accumulator = null;
        each(array, function(value, index) {
          accumulator = callback(accumulator, value, index, array);
        });
        return accumulator;
      }
      function trim(string) {
        return String(string).replace(/^ +| +$/g, "");
      }
      function parse2(ua) {
        var context = root;
        var isCustomContext = ua && typeof ua == "object" && getClassOf(ua) != "String";
        if (isCustomContext) {
          context = ua;
          ua = null;
        }
        var nav = context.navigator || {};
        var userAgent = nav.userAgent || "";
        ua || (ua = userAgent);
        var isModuleScope = isCustomContext || thisBinding == oldRoot;
        var likeChrome = isCustomContext ? !!nav.likeChrome : /\bChrome\b/.test(ua) && !/internal|\n/i.test(toString.toString());
        var objectClass = "Object", airRuntimeClass = isCustomContext ? objectClass : "ScriptBridgingProxyObject", enviroClass = isCustomContext ? objectClass : "Environment", javaClass = isCustomContext && context.java ? "JavaPackage" : getClassOf(context.java), phantomClass = isCustomContext ? objectClass : "RuntimeObject";
        var java = /\bJava/.test(javaClass) && context.java;
        var rhino = java && getClassOf(context.environment) == enviroClass;
        var alpha = java ? "a" : "\u03B1";
        var beta = java ? "b" : "\u03B2";
        var doc = context.document || {};
        var opera = context.operamini || context.opera;
        var operaClass = reOpera.test(operaClass = isCustomContext && opera ? opera["[[Class]]"] : getClassOf(opera)) ? operaClass : opera = null;
        var data;
        var arch = ua;
        var description = [];
        var prerelease = null;
        var useFeatures = ua == userAgent;
        var version2 = useFeatures && opera && typeof opera.version == "function" && opera.version();
        var isSpecialCasedOS;
        var layout = getLayout([
          { "label": "EdgeHTML", "pattern": "Edge" },
          "Trident",
          { "label": "WebKit", "pattern": "AppleWebKit" },
          "iCab",
          "Presto",
          "NetFront",
          "Tasman",
          "KHTML",
          "Gecko"
        ]);
        var name = getName([
          "Adobe AIR",
          "Arora",
          "Avant Browser",
          "Breach",
          "Camino",
          "Electron",
          "Epiphany",
          "Fennec",
          "Flock",
          "Galeon",
          "GreenBrowser",
          "iCab",
          "Iceweasel",
          "K-Meleon",
          "Konqueror",
          "Lunascape",
          "Maxthon",
          { "label": "Microsoft Edge", "pattern": "(?:Edge|Edg|EdgA|EdgiOS)" },
          "Midori",
          "Nook Browser",
          "PaleMoon",
          "PhantomJS",
          "Raven",
          "Rekonq",
          "RockMelt",
          { "label": "Samsung Internet", "pattern": "SamsungBrowser" },
          "SeaMonkey",
          { "label": "Silk", "pattern": "(?:Cloud9|Silk-Accelerated)" },
          "Sleipnir",
          "SlimBrowser",
          { "label": "SRWare Iron", "pattern": "Iron" },
          "Sunrise",
          "Swiftfox",
          "Vivaldi",
          "Waterfox",
          "WebPositive",
          { "label": "Yandex Browser", "pattern": "YaBrowser" },
          { "label": "UC Browser", "pattern": "UCBrowser" },
          "Opera Mini",
          { "label": "Opera Mini", "pattern": "OPiOS" },
          "Opera",
          { "label": "Opera", "pattern": "OPR" },
          "Chromium",
          "Chrome",
          { "label": "Chrome", "pattern": "(?:HeadlessChrome)" },
          { "label": "Chrome Mobile", "pattern": "(?:CriOS|CrMo)" },
          { "label": "Firefox", "pattern": "(?:Firefox|Minefield)" },
          { "label": "Firefox for iOS", "pattern": "FxiOS" },
          { "label": "IE", "pattern": "IEMobile" },
          { "label": "IE", "pattern": "MSIE" },
          "Safari"
        ]);
        var product = getProduct([
          { "label": "BlackBerry", "pattern": "BB10" },
          "BlackBerry",
          { "label": "Galaxy S", "pattern": "GT-I9000" },
          { "label": "Galaxy S2", "pattern": "GT-I9100" },
          { "label": "Galaxy S3", "pattern": "GT-I9300" },
          { "label": "Galaxy S4", "pattern": "GT-I9500" },
          { "label": "Galaxy S5", "pattern": "SM-G900" },
          { "label": "Galaxy S6", "pattern": "SM-G920" },
          { "label": "Galaxy S6 Edge", "pattern": "SM-G925" },
          { "label": "Galaxy S7", "pattern": "SM-G930" },
          { "label": "Galaxy S7 Edge", "pattern": "SM-G935" },
          "Google TV",
          "Lumia",
          "iPad",
          "iPod",
          "iPhone",
          "Kindle",
          { "label": "Kindle Fire", "pattern": "(?:Cloud9|Silk-Accelerated)" },
          "Nexus",
          "Nook",
          "PlayBook",
          "PlayStation Vita",
          "PlayStation",
          "TouchPad",
          "Transformer",
          { "label": "Wii U", "pattern": "WiiU" },
          "Wii",
          "Xbox One",
          { "label": "Xbox 360", "pattern": "Xbox" },
          "Xoom"
        ]);
        var manufacturer = getManufacturer({
          "Apple": { "iPad": 1, "iPhone": 1, "iPod": 1 },
          "Alcatel": {},
          "Archos": {},
          "Amazon": { "Kindle": 1, "Kindle Fire": 1 },
          "Asus": { "Transformer": 1 },
          "Barnes & Noble": { "Nook": 1 },
          "BlackBerry": { "PlayBook": 1 },
          "Google": { "Google TV": 1, "Nexus": 1 },
          "HP": { "TouchPad": 1 },
          "HTC": {},
          "Huawei": {},
          "Lenovo": {},
          "LG": {},
          "Microsoft": { "Xbox": 1, "Xbox One": 1 },
          "Motorola": { "Xoom": 1 },
          "Nintendo": { "Wii U": 1, "Wii": 1 },
          "Nokia": { "Lumia": 1 },
          "Oppo": {},
          "Samsung": { "Galaxy S": 1, "Galaxy S2": 1, "Galaxy S3": 1, "Galaxy S4": 1 },
          "Sony": { "PlayStation": 1, "PlayStation Vita": 1 },
          "Xiaomi": { "Mi": 1, "Redmi": 1 }
        });
        var os2 = getOS([
          "Windows Phone",
          "KaiOS",
          "Android",
          "CentOS",
          { "label": "Chrome OS", "pattern": "CrOS" },
          "Debian",
          { "label": "DragonFly BSD", "pattern": "DragonFly" },
          "Fedora",
          "FreeBSD",
          "Gentoo",
          "Haiku",
          "Kubuntu",
          "Linux Mint",
          "OpenBSD",
          "Red Hat",
          "SuSE",
          "Ubuntu",
          "Xubuntu",
          "Cygwin",
          "Symbian OS",
          "hpwOS",
          "webOS ",
          "webOS",
          "Tablet OS",
          "Tizen",
          "Linux",
          "Mac OS X",
          "Macintosh",
          "Mac",
          "Windows 98;",
          "Windows "
        ]);
        function getLayout(guesses) {
          return reduce(guesses, function(result, guess) {
            return result || RegExp("\\b" + (guess.pattern || qualify(guess)) + "\\b", "i").exec(ua) && (guess.label || guess);
          });
        }
        function getManufacturer(guesses) {
          return reduce(guesses, function(result, value, key) {
            return result || (value[product] || value[/^[a-z]+(?: +[a-z]+\b)*/i.exec(product)] || RegExp("\\b" + qualify(key) + "(?:\\b|\\w*\\d)", "i").exec(ua)) && key;
          });
        }
        function getName(guesses) {
          return reduce(guesses, function(result, guess) {
            return result || RegExp("\\b" + (guess.pattern || qualify(guess)) + "\\b", "i").exec(ua) && (guess.label || guess);
          });
        }
        function getOS(guesses) {
          return reduce(guesses, function(result, guess) {
            var pattern = guess.pattern || qualify(guess);
            if (!result && (result = RegExp("\\b" + pattern + "(?:/[\\d.]+|[ \\w.]*)", "i").exec(ua))) {
              result = cleanupOS(result, pattern, guess.label || guess);
            }
            return result;
          });
        }
        function getProduct(guesses) {
          return reduce(guesses, function(result, guess) {
            var pattern = guess.pattern || qualify(guess);
            if (!result && (result = RegExp("\\b" + pattern + " *\\d+[.\\w_]*", "i").exec(ua) || RegExp("\\b" + pattern + " *\\w+-[\\w]*", "i").exec(ua) || RegExp("\\b" + pattern + "(?:; *(?:[a-z]+[_-])?[a-z]+\\d+|[^ ();-]*)", "i").exec(ua))) {
              if ((result = String(guess.label && !RegExp(pattern, "i").test(guess.label) ? guess.label : result).split("/"))[1] && !/[\d.]+/.test(result[0])) {
                result[0] += " " + result[1];
              }
              guess = guess.label || guess;
              result = format(result[0].replace(RegExp(pattern, "i"), guess).replace(RegExp("; *(?:" + guess + "[_-])?", "i"), " ").replace(RegExp("(" + guess + ")[-_.]?(\\w)", "i"), "$1 $2"));
            }
            return result;
          });
        }
        function getVersion(patterns) {
          return reduce(patterns, function(result, pattern) {
            return result || (RegExp(pattern + "(?:-[\\d.]+/|(?: for [\\w-]+)?[ /-])([\\d.]+[^ ();/_-]*)", "i").exec(ua) || 0)[1] || null;
          });
        }
        function toStringPlatform() {
          return this.description || "";
        }
        layout && (layout = [layout]);
        if (/\bAndroid\b/.test(os2) && !product && (data = /\bAndroid[^;]*;(.*?)(?:Build|\) AppleWebKit)\b/i.exec(ua))) {
          product = trim(data[1]).replace(/^[a-z]{2}-[a-z]{2};\s*/i, "") || null;
        }
        if (manufacturer && !product) {
          product = getProduct([manufacturer]);
        } else if (manufacturer && product) {
          product = product.replace(RegExp("^(" + qualify(manufacturer) + ")[-_.\\s]", "i"), manufacturer + " ").replace(RegExp("^(" + qualify(manufacturer) + ")[-_.]?(\\w)", "i"), manufacturer + " $2");
        }
        if (data = /\bGoogle TV\b/.exec(product)) {
          product = data[0];
        }
        if (/\bSimulator\b/i.test(ua)) {
          product = (product ? product + " " : "") + "Simulator";
        }
        if (name == "Opera Mini" && /\bOPiOS\b/.test(ua)) {
          description.push("running in Turbo/Uncompressed mode");
        }
        if (name == "IE" && /\blike iPhone OS\b/.test(ua)) {
          data = parse2(ua.replace(/like iPhone OS/, ""));
          manufacturer = data.manufacturer;
          product = data.product;
        } else if (/^iP/.test(product)) {
          name || (name = "Safari");
          os2 = "iOS" + ((data = / OS ([\d_]+)/i.exec(ua)) ? " " + data[1].replace(/_/g, ".") : "");
        } else if (name == "Konqueror" && /^Linux\b/i.test(os2)) {
          os2 = "Kubuntu";
        } else if (manufacturer && manufacturer != "Google" && (/Chrome/.test(name) && !/\bMobile Safari\b/i.test(ua) || /\bVita\b/.test(product)) || /\bAndroid\b/.test(os2) && /^Chrome/.test(name) && /\bVersion\//i.test(ua)) {
          name = "Android Browser";
          os2 = /\bAndroid\b/.test(os2) ? os2 : "Android";
        } else if (name == "Silk") {
          if (!/\bMobi/i.test(ua)) {
            os2 = "Android";
            description.unshift("desktop mode");
          }
          if (/Accelerated *= *true/i.test(ua)) {
            description.unshift("accelerated");
          }
        } else if (name == "UC Browser" && /\bUCWEB\b/.test(ua)) {
          description.push("speed mode");
        } else if (name == "PaleMoon" && (data = /\bFirefox\/([\d.]+)\b/.exec(ua))) {
          description.push("identifying as Firefox " + data[1]);
        } else if (name == "Firefox" && (data = /\b(Mobile|Tablet|TV)\b/i.exec(ua))) {
          os2 || (os2 = "Firefox OS");
          product || (product = data[1]);
        } else if (!name || (data = !/\bMinefield\b/i.test(ua) && /\b(?:Firefox|Safari)\b/.exec(name))) {
          if (name && !product && /[\/,]|^[^(]+?\)/.test(ua.slice(ua.indexOf(data + "/") + 8))) {
            name = null;
          }
          if ((data = product || manufacturer || os2) && (product || manufacturer || /\b(?:Android|Symbian OS|Tablet OS|webOS)\b/.test(os2))) {
            name = /[a-z]+(?: Hat)?/i.exec(/\bAndroid\b/.test(os2) ? os2 : data) + " Browser";
          }
        } else if (name == "Electron" && (data = (/\bChrome\/([\d.]+)\b/.exec(ua) || 0)[1])) {
          description.push("Chromium " + data);
        }
        if (!version2) {
          version2 = getVersion([
            "(?:Cloud9|CriOS|CrMo|Edge|Edg|EdgA|EdgiOS|FxiOS|HeadlessChrome|IEMobile|Iron|Opera ?Mini|OPiOS|OPR|Raven|SamsungBrowser|Silk(?!/[\\d.]+$)|UCBrowser|YaBrowser)",
            "Version",
            qualify(name),
            "(?:Firefox|Minefield|NetFront)"
          ]);
        }
        if (data = layout == "iCab" && parseFloat(version2) > 3 && "WebKit" || /\bOpera\b/.test(name) && (/\bOPR\b/.test(ua) ? "Blink" : "Presto") || /\b(?:Midori|Nook|Safari)\b/i.test(ua) && !/^(?:Trident|EdgeHTML)$/.test(layout) && "WebKit" || !layout && /\bMSIE\b/i.test(ua) && (os2 == "Mac OS" ? "Tasman" : "Trident") || layout == "WebKit" && /\bPlayStation\b(?! Vita\b)/i.test(name) && "NetFront") {
          layout = [data];
        }
        if (name == "IE" && (data = (/; *(?:XBLWP|ZuneWP)(\d+)/i.exec(ua) || 0)[1])) {
          name += " Mobile";
          os2 = "Windows Phone " + (/\+$/.test(data) ? data : data + ".x");
          description.unshift("desktop mode");
        } else if (/\bWPDesktop\b/i.test(ua)) {
          name = "IE Mobile";
          os2 = "Windows Phone 8.x";
          description.unshift("desktop mode");
          version2 || (version2 = (/\brv:([\d.]+)/.exec(ua) || 0)[1]);
        } else if (name != "IE" && layout == "Trident" && (data = /\brv:([\d.]+)/.exec(ua))) {
          if (name) {
            description.push("identifying as " + name + (version2 ? " " + version2 : ""));
          }
          name = "IE";
          version2 = data[1];
        }
        if (useFeatures) {
          if (isHostType(context, "global")) {
            if (java) {
              data = java.lang.System;
              arch = data.getProperty("os.arch");
              os2 = os2 || data.getProperty("os.name") + " " + data.getProperty("os.version");
            }
            if (rhino) {
              try {
                version2 = context.require("ringo/engine").version.join(".");
                name = "RingoJS";
              } catch (e) {
                if ((data = context.system) && data.global.system == context.system) {
                  name = "Narwhal";
                  os2 || (os2 = data[0].os || null);
                }
              }
              if (!name) {
                name = "Rhino";
              }
            } else if (typeof context.process == "object" && !context.process.browser && (data = context.process)) {
              if (typeof data.versions == "object") {
                if (typeof data.versions.electron == "string") {
                  description.push("Node " + data.versions.node);
                  name = "Electron";
                  version2 = data.versions.electron;
                } else if (typeof data.versions.nw == "string") {
                  description.push("Chromium " + version2, "Node " + data.versions.node);
                  name = "NW.js";
                  version2 = data.versions.nw;
                }
              }
              if (!name) {
                name = "Node.js";
                arch = data.arch;
                os2 = data.platform;
                version2 = /[\d.]+/.exec(data.version);
                version2 = version2 ? version2[0] : null;
              }
            }
          } else if (getClassOf(data = context.runtime) == airRuntimeClass) {
            name = "Adobe AIR";
            os2 = data.flash.system.Capabilities.os;
          } else if (getClassOf(data = context.phantom) == phantomClass) {
            name = "PhantomJS";
            version2 = (data = data.version || null) && data.major + "." + data.minor + "." + data.patch;
          } else if (typeof doc.documentMode == "number" && (data = /\bTrident\/(\d+)/i.exec(ua))) {
            version2 = [version2, doc.documentMode];
            if ((data = +data[1] + 4) != version2[1]) {
              description.push("IE " + version2[1] + " mode");
              layout && (layout[1] = "");
              version2[1] = data;
            }
            version2 = name == "IE" ? String(version2[1].toFixed(1)) : version2[0];
          } else if (typeof doc.documentMode == "number" && /^(?:Chrome|Firefox)\b/.test(name)) {
            description.push("masking as " + name + " " + version2);
            name = "IE";
            version2 = "11.0";
            layout = ["Trident"];
            os2 = "Windows";
          }
          os2 = os2 && format(os2);
        }
        if (version2 && (data = /(?:[ab]|dp|pre|[ab]\d+pre)(?:\d+\+?)?$/i.exec(version2) || /(?:alpha|beta)(?: ?\d)?/i.exec(ua + ";" + (useFeatures && nav.appMinorVersion)) || /\bMinefield\b/i.test(ua) && "a")) {
          prerelease = /b/i.test(data) ? "beta" : "alpha";
          version2 = version2.replace(RegExp(data + "\\+?$"), "") + (prerelease == "beta" ? beta : alpha) + (/\d+\+?/.exec(data) || "");
        }
        if (name == "Fennec" || name == "Firefox" && /\b(?:Android|Firefox OS|KaiOS)\b/.test(os2)) {
          name = "Firefox Mobile";
        } else if (name == "Maxthon" && version2) {
          version2 = version2.replace(/\.[\d.]+/, ".x");
        } else if (/\bXbox\b/i.test(product)) {
          if (product == "Xbox 360") {
            os2 = null;
          }
          if (product == "Xbox 360" && /\bIEMobile\b/.test(ua)) {
            description.unshift("mobile mode");
          }
        } else if ((/^(?:Chrome|IE|Opera)$/.test(name) || name && !product && !/Browser|Mobi/.test(name)) && (os2 == "Windows CE" || /Mobi/i.test(ua))) {
          name += " Mobile";
        } else if (name == "IE" && useFeatures) {
          try {
            if (context.external === null) {
              description.unshift("platform preview");
            }
          } catch (e) {
            description.unshift("embedded");
          }
        } else if ((/\bBlackBerry\b/.test(product) || /\bBB10\b/.test(ua)) && (data = (RegExp(product.replace(/ +/g, " *") + "/([.\\d]+)", "i").exec(ua) || 0)[1] || version2)) {
          data = [data, /BB10/.test(ua)];
          os2 = (data[1] ? (product = null, manufacturer = "BlackBerry") : "Device Software") + " " + data[0];
          version2 = null;
        } else if (this != forOwn && product != "Wii" && (useFeatures && opera || /Opera/.test(name) && /\b(?:MSIE|Firefox)\b/i.test(ua) || name == "Firefox" && /\bOS X (?:\d+\.){2,}/.test(os2) || name == "IE" && (os2 && !/^Win/.test(os2) && version2 > 5.5 || /\bWindows XP\b/.test(os2) && version2 > 8 || version2 == 8 && !/\bTrident\b/.test(ua))) && !reOpera.test(data = parse2.call(forOwn, ua.replace(reOpera, "") + ";")) && data.name) {
          data = "ing as " + data.name + ((data = data.version) ? " " + data : "");
          if (reOpera.test(name)) {
            if (/\bIE\b/.test(data) && os2 == "Mac OS") {
              os2 = null;
            }
            data = "identify" + data;
          } else {
            data = "mask" + data;
            if (operaClass) {
              name = format(operaClass.replace(/([a-z])([A-Z])/g, "$1 $2"));
            } else {
              name = "Opera";
            }
            if (/\bIE\b/.test(data)) {
              os2 = null;
            }
            if (!useFeatures) {
              version2 = null;
            }
          }
          layout = ["Presto"];
          description.push(data);
        }
        if (data = (/\bAppleWebKit\/([\d.]+\+?)/i.exec(ua) || 0)[1]) {
          data = [parseFloat(data.replace(/\.(\d)$/, ".0$1")), data];
          if (name == "Safari" && data[1].slice(-1) == "+") {
            name = "WebKit Nightly";
            prerelease = "alpha";
            version2 = data[1].slice(0, -1);
          } else if (version2 == data[1] || version2 == (data[2] = (/\bSafari\/([\d.]+\+?)/i.exec(ua) || 0)[1])) {
            version2 = null;
          }
          data[1] = (/\b(?:Headless)?Chrome\/([\d.]+)/i.exec(ua) || 0)[1];
          if (data[0] == 537.36 && data[2] == 537.36 && parseFloat(data[1]) >= 28 && layout == "WebKit") {
            layout = ["Blink"];
          }
          if (!useFeatures || !likeChrome && !data[1]) {
            layout && (layout[1] = "like Safari");
            data = (data = data[0], data < 400 ? 1 : data < 500 ? 2 : data < 526 ? 3 : data < 533 ? 4 : data < 534 ? "4+" : data < 535 ? 5 : data < 537 ? 6 : data < 538 ? 7 : data < 601 ? 8 : data < 602 ? 9 : data < 604 ? 10 : data < 606 ? 11 : data < 608 ? 12 : "12");
          } else {
            layout && (layout[1] = "like Chrome");
            data = data[1] || (data = data[0], data < 530 ? 1 : data < 532 ? 2 : data < 532.05 ? 3 : data < 533 ? 4 : data < 534.03 ? 5 : data < 534.07 ? 6 : data < 534.1 ? 7 : data < 534.13 ? 8 : data < 534.16 ? 9 : data < 534.24 ? 10 : data < 534.3 ? 11 : data < 535.01 ? 12 : data < 535.02 ? "13+" : data < 535.07 ? 15 : data < 535.11 ? 16 : data < 535.19 ? 17 : data < 536.05 ? 18 : data < 536.1 ? 19 : data < 537.01 ? 20 : data < 537.11 ? "21+" : data < 537.13 ? 23 : data < 537.18 ? 24 : data < 537.24 ? 25 : data < 537.36 ? 26 : layout != "Blink" ? "27" : "28");
          }
          layout && (layout[1] += " " + (data += typeof data == "number" ? ".x" : /[.+]/.test(data) ? "" : "+"));
          if (name == "Safari" && (!version2 || parseInt(version2) > 45)) {
            version2 = data;
          } else if (name == "Chrome" && /\bHeadlessChrome/i.test(ua)) {
            description.unshift("headless");
          }
        }
        if (name == "Opera" && (data = /\bzbov|zvav$/.exec(os2))) {
          name += " ";
          description.unshift("desktop mode");
          if (data == "zvav") {
            name += "Mini";
            version2 = null;
          } else {
            name += "Mobile";
          }
          os2 = os2.replace(RegExp(" *" + data + "$"), "");
        } else if (name == "Safari" && /\bChrome\b/.exec(layout && layout[1])) {
          description.unshift("desktop mode");
          name = "Chrome Mobile";
          version2 = null;
          if (/\bOS X\b/.test(os2)) {
            manufacturer = "Apple";
            os2 = "iOS 4.3+";
          } else {
            os2 = null;
          }
        } else if (/\bSRWare Iron\b/.test(name) && !version2) {
          version2 = getVersion("Chrome");
        }
        if (version2 && version2.indexOf(data = /[\d.]+$/.exec(os2)) == 0 && ua.indexOf("/" + data + "-") > -1) {
          os2 = trim(os2.replace(data, ""));
        }
        if (os2 && os2.indexOf(name) != -1 && !RegExp(name + " OS").test(os2)) {
          os2 = os2.replace(RegExp(" *" + qualify(name) + " *"), "");
        }
        if (layout && !/\b(?:Avant|Nook)\b/.test(name) && (/Browser|Lunascape|Maxthon/.test(name) || name != "Safari" && /^iOS/.test(os2) && /\bSafari\b/.test(layout[1]) || /^(?:Adobe|Arora|Breach|Midori|Opera|Phantom|Rekonq|Rock|Samsung Internet|Sleipnir|SRWare Iron|Vivaldi|Web)/.test(name) && layout[1])) {
          (data = layout[layout.length - 1]) && description.push(data);
        }
        if (description.length) {
          description = ["(" + description.join("; ") + ")"];
        }
        if (manufacturer && product && product.indexOf(manufacturer) < 0) {
          description.push("on " + manufacturer);
        }
        if (product) {
          description.push((/^on /.test(description[description.length - 1]) ? "" : "on ") + product);
        }
        if (os2) {
          data = / ([\d.+]+)$/.exec(os2);
          isSpecialCasedOS = data && os2.charAt(os2.length - data[0].length - 1) == "/";
          os2 = {
            "architecture": 32,
            "family": data && !isSpecialCasedOS ? os2.replace(data[0], "") : os2,
            "version": data ? data[1] : null,
            "toString": function() {
              var version3 = this.version;
              return this.family + (version3 && !isSpecialCasedOS ? " " + version3 : "") + (this.architecture == 64 ? " 64-bit" : "");
            }
          };
        }
        if ((data = /\b(?:AMD|IA|Win|WOW|x86_|x)64\b/i.exec(arch)) && !/\bi686\b/i.test(arch)) {
          if (os2) {
            os2.architecture = 64;
            os2.family = os2.family.replace(RegExp(" *" + data), "");
          }
          if (name && (/\bWOW64\b/i.test(ua) || useFeatures && /\w(?:86|32)$/.test(nav.cpuClass || nav.platform) && !/\bWin64; x64\b/i.test(ua))) {
            description.unshift("32-bit");
          }
        } else if (os2 && /^OS X/.test(os2.family) && name == "Chrome" && parseFloat(version2) >= 39) {
          os2.architecture = 64;
        }
        ua || (ua = null);
        var platform3 = {};
        platform3.description = ua;
        platform3.layout = layout && layout[0];
        platform3.manufacturer = manufacturer;
        platform3.name = name;
        platform3.prerelease = prerelease;
        platform3.product = product;
        platform3.ua = ua;
        platform3.version = name && version2;
        platform3.os = os2 || {
          /**
           * The CPU architecture the OS is built for.
           *
           * @memberOf platform.os
           * @type number|null
           */
          "architecture": null,
          /**
           * The family of the OS.
           *
           * Common values include:
           * "Windows", "Windows Server 2008 R2 / 7", "Windows Server 2008 / Vista",
           * "Windows XP", "OS X", "Linux", "Ubuntu", "Debian", "Fedora", "Red Hat",
           * "SuSE", "Android", "iOS" and "Windows Phone"
           *
           * @memberOf platform.os
           * @type string|null
           */
          "family": null,
          /**
           * The version of the OS.
           *
           * @memberOf platform.os
           * @type string|null
           */
          "version": null,
          /**
           * Returns the OS string.
           *
           * @memberOf platform.os
           * @returns {string} The OS string.
           */
          "toString": function() {
            return "null";
          }
        };
        platform3.parse = parse2;
        platform3.toString = toStringPlatform;
        if (platform3.version) {
          description.unshift(version2);
        }
        if (platform3.name) {
          description.unshift(name);
        }
        if (os2 && name && !(os2 == String(os2).split(" ")[0] && (os2 == name.split(" ")[0] || product))) {
          description.push(product ? "(" + os2 + ")" : "on " + os2);
        }
        if (description.length) {
          platform3.description = description.join(" ");
        }
        return platform3;
      }
      var platform2 = parse2();
      if (typeof define == "function" && typeof define.amd == "object" && define.amd) {
        root.platform = platform2;
        define(function() {
          return platform2;
        });
      } else if (freeExports && freeModule) {
        forOwn(platform2, function(value, key) {
          freeExports[key] = value;
        });
      } else {
        root.platform = platform2;
      }
    }).call(exports);
  }
});

// cloudflare/auth.ts
function constantTimeEqual(a, b) {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}
async function signPayloadHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function verifyWorkerAuth(request, env) {
  const secret = env.WORKER_AUTH_SECRET?.trim();
  if (!secret) return false;
  const authHeader = request.headers.get("authorization") ?? "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token && constantTimeEqual(token, secret)) {
      return true;
    }
  }
  const tsHeader = request.headers.get("x-onyx-timestamp") ?? "";
  const sigHeader = request.headers.get("x-onyx-signature") ?? "";
  if (tsHeader && sigHeader) {
    const ts = Number(tsHeader);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 6e4) {
      return false;
    }
    const url2 = new URL(request.url);
    const expected = await signPayloadHex(secret, `${request.method.toUpperCase()}:${url2.pathname}:${tsHeader}`);
    return constantTimeEqual(sigHeader, expected);
  }
  return false;
}
function redactSecrets(input, env) {
  let out = input;
  const secrets = [env.WORKER_AUTH_SECRET, env.HF_TOKEN].filter(
    (s) => typeof s === "string" && s.trim().length > 4
  );
  for (const s of secrets) {
    out = out.split(s.trim()).join("[REDACTED]");
  }
  return out;
}

// cloudflare/checkpoint-manager.ts
init_job_manager();
var jobPayloadKey = (jobId) => `job_payload:${jobId}`;
var checkpointKey = (jobId, checkpointId) => `job_ckpt:${jobId}:${checkpointId}`;
async function saveCheckpoint(env, checkpoint) {
  await env.AGENT_STATE.put(
    checkpointKey(checkpoint.jobId, checkpoint.checkpointId),
    JSON.stringify(checkpoint),
    { expirationTtl: 60 * 60 * 24 * 14 }
  );
}
async function loadCheckpoint(env, jobId, checkpointId) {
  if (!checkpointId) return null;
  return env.AGENT_STATE.get(checkpointKey(jobId, checkpointId), "json");
}
async function acquireJobLock(env, jobId, owner, ttlSeconds = 300) {
  return callJobState(env, jobId, {
    op: "acquireLock",
    owner,
    ttlSeconds
  });
}
async function releaseJobLock(env, jobId, owner) {
  await callJobState(env, jobId, { op: "releaseLock", owner });
}
async function requestCancellation(env, jobId) {
  await callJobState(env, jobId, { op: "requestCancellation" });
}
async function isCancellationRequested(env, jobId) {
  return callJobState(env, jobId, { op: "isCancellationRequested" });
}

// cloudflare/hf-sync.ts
var HF_BASE = "https://huggingface.co";
var DEFAULT_HF_REPO_NAME = "onyxagent-workspace";
var WORKSPACE_TTL_SECONDS = 60 * 60 * 24 * 30;
var wsIndexKey = (workspaceId) => `ws:idx:${workspaceId}`;
var wsFileKey = (workspaceId, relPath2) => `ws:file:${workspaceId}:${relPath2}`;
function normalizeRelPath(raw) {
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^\/home\/user\/+/, "");
  cleaned = cleaned.replace(/^\/home\/user$/, "");
  cleaned = cleaned.replace(/^\/+/, "");
  cleaned = cleaned.replace(/^\.\//, "");
  if (!cleaned || cleaned === ".") {
    throw new Error("Path is required");
  }
  if (cleaned.split("/").some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid relative workspace path: ${raw}`);
  }
  return cleaned;
}
async function sha256Hex(content) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function encodeBase64Utf8(content) {
  const bytes = new TextEncoder().encode(content);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}
async function getWorkspaceIndex(env, workspaceId) {
  const existing = await env.AGENT_STATE.get(wsIndexKey(workspaceId), "json");
  if (existing) return existing;
  return {
    workspaceId,
    files: {},
    dirs: [],
    lastSnapshotId: null,
    updatedAt: Date.now()
  };
}
async function saveWorkspaceIndex(env, index) {
  index.updatedAt = Date.now();
  await env.AGENT_STATE.put(wsIndexKey(index.workspaceId), JSON.stringify(index), {
    expirationTtl: WORKSPACE_TTL_SECONDS
  });
}
async function readWorkspaceFile(env, workspaceId, relPath2) {
  const norm = normalizeRelPath(relPath2);
  return env.AGENT_STATE.get(wsFileKey(workspaceId, norm), "text");
}
async function writeWorkspaceFile(env, workspaceId, relPath2, content) {
  const norm = normalizeRelPath(relPath2);
  const sha = await sha256Hex(content);
  const size = new TextEncoder().encode(content).byteLength;
  const index = await getWorkspaceIndex(env, workspaceId);
  index.files[norm] = {
    path: norm,
    size,
    updatedAt: Date.now(),
    sha256: sha
  };
  await Promise.all([
    env.AGENT_STATE.put(wsFileKey(workspaceId, norm), content, {
      expirationTtl: WORKSPACE_TTL_SECONDS
    }),
    saveWorkspaceIndex(env, index)
  ]);
  return { path: norm, size, sha256: sha };
}
async function deleteWorkspaceFile(env, workspaceId, relPath2) {
  const norm = normalizeRelPath(relPath2);
  const index = await getWorkspaceIndex(env, workspaceId);
  delete index.files[norm];
  await Promise.all([
    env.AGENT_STATE.delete(wsFileKey(workspaceId, norm)),
    saveWorkspaceIndex(env, index)
  ]);
}
async function resolveHfRepo(hfToken, explicitRepo) {
  const cleaned = (explicitRepo ?? "").trim();
  if (cleaned && cleaned.includes("/")) return cleaned;
  const whoamiRes = await fetch(`${HF_BASE}/api/whoami-v2`, {
    headers: { authorization: `Bearer ${hfToken}` },
    // Bounded: an unbounded HF call stalled the whole slice (and with it
    // the completion path) forever.
    signal: AbortSignal.timeout(3e4)
  });
  if (!whoamiRes.ok) {
    throw new Error(`Hugging Face auth check failed (${whoamiRes.status})`);
  }
  const whoami = await whoamiRes.json();
  const user = (whoami.name ?? "").trim();
  if (!user) throw new Error("Hugging Face whoami did not return username");
  return `${user}/${cleaned || DEFAULT_HF_REPO_NAME}`;
}
async function restoreFromHuggingFaceIfNeeded(env, workspaceId, explicitRepo) {
  const hfToken = env.HF_TOKEN?.trim();
  if (!hfToken) {
    return { restored: false, filesRestored: 0, snapshotId: null };
  }
  const index = await getWorkspaceIndex(env, workspaceId);
  if (Object.keys(index.files).length > 0) {
    return { restored: false, filesRestored: 0, snapshotId: index.lastSnapshotId ?? null };
  }
  try {
    const repo = await resolveHfRepo(hfToken, explicitRepo);
    const prefix = `workspaces/${workspaceId}`;
    const treeRes = await fetch(
      `${HF_BASE}/api/datasets/${repo}/tree/main/${encodeURIComponent(prefix)}?recursive=true`,
      { headers: { authorization: `Bearer ${hfToken}` }, signal: AbortSignal.timeout(3e4) }
    );
    if (!treeRes.ok) {
      return { restored: false, filesRestored: 0, snapshotId: null };
    }
    const items = await treeRes.json();
    const fileItems = items.filter((item) => item.type === "file" && typeof item.path === "string");
    let count = 0;
    for (const item of fileItems.slice(0, 120)) {
      const fullPath = item.path;
      const rel = fullPath.startsWith(`${prefix}/`) ? fullPath.slice(prefix.length + 1) : fullPath;
      if (!rel || rel.includes("..")) continue;
      const rawRes = await fetch(`${HF_BASE}/datasets/${repo}/resolve/main/${fullPath}`, {
        headers: { authorization: `Bearer ${hfToken}` },
        signal: AbortSignal.timeout(6e4)
      });
      if (!rawRes.ok) continue;
      const text = await rawRes.text();
      await writeWorkspaceFile(env, workspaceId, rel, text);
      count += 1;
    }
    const snapshotId = count > 0 ? `hf_restore_${Date.now()}` : null;
    if (snapshotId) {
      const refreshed = await getWorkspaceIndex(env, workspaceId);
      refreshed.lastSnapshotId = snapshotId;
      await saveWorkspaceIndex(env, refreshed);
    }
    return { restored: count > 0, filesRestored: count, snapshotId };
  } catch {
    return { restored: false, filesRestored: 0, snapshotId: null };
  }
}
async function pushToHuggingFaceSnapshot(env, workspaceId, opts = {}) {
  const hfToken = env.HF_TOKEN?.trim();
  if (!hfToken) {
    return { ok: false, snapshotId: null, filesCommitted: 0, error: "not_configured" };
  }
  const index = await getWorkspaceIndex(env, workspaceId);
  const paths = Object.keys(index.files);
  if (paths.length === 0) {
    return { ok: true, snapshotId: index.lastSnapshotId ?? null, filesCommitted: 0 };
  }
  try {
    const repo = await resolveHfRepo(hfToken, opts.explicitRepo);
    await fetch(`${HF_BASE}/api/repos/create`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hfToken}`,
        "content-type": "application/json"
      },
      signal: AbortSignal.timeout(3e4),
      body: JSON.stringify({
        type: "dataset",
        name: repo.split("/")[1] || DEFAULT_HF_REPO_NAME,
        private: true
      })
    }).catch(() => {
    });
    const lines = [
      JSON.stringify({
        key: "header",
        value: {
          summary: opts.summary || `Onyx Cloudflare Worker checkpoint (${opts.jobId || workspaceId})`
        }
      })
    ];
    let committed = 0;
    for (const rel of paths.slice(0, 120)) {
      const content = await readWorkspaceFile(env, workspaceId, rel);
      if (content === null) continue;
      lines.push(
        JSON.stringify({
          key: "file",
          value: {
            content: encodeBase64Utf8(content),
            path: `workspaces/${workspaceId}/${rel}`,
            encoding: "base64"
          }
        })
      );
      committed += 1;
    }
    if (committed === 0) {
      return { ok: true, snapshotId: index.lastSnapshotId ?? null, filesCommitted: 0 };
    }
    const commitRes = await fetch(`${HF_BASE}/api/datasets/${repo}/commit/main`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hfToken}`,
        "content-type": "application/x-ndjson"
      },
      body: lines.join("\n"),
      // Snapshot commits upload the whole workspace — generous, but FINITE.
      signal: AbortSignal.timeout(12e4)
    });
    if (!commitRes.ok) {
      const body = await commitRes.text().catch(() => "");
      return {
        ok: false,
        snapshotId: null,
        filesCommitted: 0,
        error: `HF commit failed (${commitRes.status}): ${body.slice(0, 200)}`
      };
    }
    const parsed = await commitRes.json().catch(() => ({}));
    const snapshotId = parsed.commitOid || `hf_${Date.now()}`;
    index.lastSnapshotId = snapshotId;
    await saveWorkspaceIndex(env, index);
    return { ok: true, snapshotId, filesCommitted: committed };
  } catch (err) {
    return {
      ok: false,
      snapshotId: null,
      filesCommitted: 0,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

// cloudflare/job-state-do.ts
var JOB_KEY = "job";
var LOCK_KEY = "meta:lock";
var CANCEL_KEY = "meta:cancel";
var EVENT_SEQ_KEY = "meta:eventSeq";
var EVENT_PREFIX = "event:";
var DESTRUCT_AT_KEY = "meta:destructAt";
var MAX_STORED_EVENTS2 = 6e3;
var TERMINAL_STATUSES = /* @__PURE__ */ new Set(["COMPLETED", "FAILED", "CANCELLED"]);
var WATCHDOG_TICK_MS = 9e4;
var WATCHDOG_STALE_MS = 6 * 6e4;
var MAX_WATCHDOG_RESUMES = 3;
var LOCK_TTL_MS = 3e5;
function eventKey(seq) {
  return `${EVENT_PREFIX}${String(seq).padStart(6, "0")}`;
}
function lifecycleEventTypeForStatus(status) {
  switch (status) {
    case "CREATED":
      return "job.created";
    case "QUEUED":
      return "job.queued";
    case "STARTING":
      return "job.started";
    case "CHECKPOINTING":
      return "checkpoint.created";
    case "COMPLETED":
      return "job.completed";
    case "FAILED":
      return "job.failed";
    case "CANCELLED":
      return "job.cancelled";
    default:
      return null;
  }
}
var SSE_HEARTBEAT_MS = 15e3;
var AgentJobState = class _AgentJobState {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    /** Live SSE subscribers — appended events are written DIRECTLY to their
     * streams. This is the 2026-12-26 real-time delivery PRD's core change:
     * the old delivery path polled the DO 2× per 150ms per subscriber
     * (~13 requests/s), which alone exhausted the 13k/day Durable Objects
     * FREE-TIER request quota in a handful of runs — once throttled, event
     * appends began failing silently mid-run and the finished job landed as
     * one accumulated blob (the reported "full response at once, not even
     * streamed"). Event-driven broadcast removes the read polling entirely:
     * appendEvents is now the ONLY thing that touches the DO during a run. */
    this.sseSubscribers = /* @__PURE__ */ new Set();
    this.heartbeatTimer = null;
  }
  async fetch(request) {
    let op = "";
    try {
      const body = await request.json();
      op = String(body?.op ?? "");
      if (op === "sse") {
        return this.openSseStream(Number(body?.afterSeq ?? 0));
      }
      const result = await this.dispatch(op, body);
      return new Response(JSON.stringify({ ok: true, result }), {
        headers: { "content-type": "application/json" }
      });
    } catch (err) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          op
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
  }
  // ── SSE broadcast ────────────────────────────────────────────────────────
  /** The exact wire format the app bridge + client pump already speak. */
  static agentFrame(ev) {
    return `event: agent
id: ${ev.seq}
data: ${JSON.stringify({
      type: ev.type,
      data: ev.data,
      i: ev.seq,
      ts: ev.timestamp
    })}

`;
  }
  writeFrame(sub, text) {
    try {
      sub.ctl.enqueue(new TextEncoder().encode(text));
      return true;
    } catch {
      return false;
    }
  }
  broadcast(text, seq) {
    for (const sub of this.sseSubscribers) {
      if (!this.writeFrame(sub, text)) {
        this.sseSubscribers.delete(sub);
      } else if (seq !== null) {
        sub.lastSeq = seq;
      }
    }
    this.reapHeartbeat();
  }
  /** Start the shared heartbeat only while subscribers exist. */
  reapHeartbeat() {
    if (this.sseSubscribers.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    } else if (this.sseSubscribers.size > 0 && !this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const sub of this.sseSubscribers) {
          if (!this.writeFrame(sub, `: hb ${Date.now()}

`)) {
            this.sseSubscribers.delete(sub);
          }
        }
        this.reapHeartbeat();
      }, SSE_HEARTBEAT_MS);
    }
  }
  /**
   * Open a live SSE subscription with cursor replay: everything after
   * afterSeq is written immediately (the reconnection contract — Last-Event-
   * ID / after), then live events broadcast as they are appended. A
   * terminal job replays its tail and closes with `done`, so a reconnecting
   * client still lands correctly.
   */
  openSseStream(afterSeq) {
    const stream2 = new ReadableStream({
      start: async (ctl) => {
        const sub = { ctl, lastSeq: afterSeq };
        this.sseSubscribers.add(sub);
        this.reapHeartbeat();
        try {
          const missed = await this.getEvents(afterSeq);
          for (const ev of missed) {
            if (!this.writeFrame(sub, _AgentJobState.agentFrame(ev))) return;
            sub.lastSeq = ev.seq;
          }
          const job = await this.getJob();
          if (job && TERMINAL_STATUSES.has(job.status)) {
            if (this.writeFrame(sub, this.doneFrame(job))) {
              try {
                sub.ctl.close();
              } catch {
              }
            }
            this.sseSubscribers.delete(sub);
            this.reapHeartbeat();
          }
        } catch {
          this.sseSubscribers.delete(sub);
          this.reapHeartbeat();
        }
      },
      cancel: () => void 0
      // registration is reaped on the first failed write
    });
    return new Response(stream2, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no"
      }
    });
  }
  doneFrame(job) {
    return `event: done
data: ${JSON.stringify({
      status: job.status,
      job: { jobId: job.jobId, status: job.status, error: job.error ?? null }
    })}

`;
  }
  async alarm() {
    const job = await this.getJob();
    if (!job) {
      await this.state.storage.deleteAll();
      return;
    }
    if (TERMINAL_STATUSES.has(job.status)) {
      const destructAt = Number(
        await this.state.storage.get(DESTRUCT_AT_KEY) ?? 0
      );
      if (destructAt && Date.now() >= destructAt) {
        await this.state.storage.deleteAll();
        return;
      }
      await this.state.storage.setAlarm(destructAt || Date.now() + 14 * 24 * 60 * 60 * 1e3);
      return;
    }
    const lock = await this.state.storage.get(LOCK_KEY);
    const lockHeld = !!lock && lock.expiresAt > Date.now();
    const lastProgressAt = job.lastProgressAt ?? job.updatedAt ?? 0;
    const fresh = Date.now() - lastProgressAt < WATCHDOG_STALE_MS;
    if (lockHeld || fresh) {
      await this.state.storage.setAlarm(Date.now() + WATCHDOG_TICK_MS);
      return;
    }
    const resumes = (job.watchdogResumes ?? 0) + 1;
    if (resumes > MAX_WATCHDOG_RESUMES) {
      await this.transition(job, "FAILED", {
        watchdogResumes: resumes,
        error: "Execution stalled after repeated interruptions and could not resume from its latest checkpoint. Completed work was preserved.",
        completedAt: Date.now()
      });
      return;
    }
    const resumed = await this.transition(job, "QUEUED", {
      watchdogResumes: resumes,
      attempt: (job.attempt ?? 0) + 1,
      checkpointId: job.checkpointId ?? void 0
    });
    await this.appendEvents(resumed, [
      {
        type: "job.resumed",
        data: {
          reason: "watchdog",
          resumes,
          checkpointId: job.checkpointId ?? null,
          stalledMs: Date.now() - lastProgressAt
        }
      }
    ]);
    try {
      await this.env.AGENT_QUEUE.send({
        jobId: resumed.jobId,
        action: job.checkpointId ? "continue" : "start",
        checkpointId: job.checkpointId,
        attempt: resumed.attempt
      });
    } catch (err) {
      await this.transition(resumed, "FAILED", {
        error: `Watchdog resume failed to re-enqueue: ${err instanceof Error ? err.message : String(err)}`,
        completedAt: Date.now()
      });
      return;
    }
    await this.state.storage.setAlarm(Date.now() + WATCHDOG_TICK_MS);
  }
  async dispatch(op, args) {
    switch (op) {
      case "getJob":
        return this.getJob();
      case "saveJob":
        return this.saveJob(args.record);
      case "transition":
        return this.transition(
          args.record,
          args.nextStatus,
          args.patch ?? {}
        );
      case "appendEvents":
        return this.appendEvents(
          args.job,
          args.entries ?? []
        );
      case "getEvents":
        return this.getEvents(Number(args.afterSeq ?? 0));
      case "acquireLock":
        return this.acquireLock(String(args.owner ?? ""), Number(args.ttlSeconds ?? 120));
      case "releaseLock":
        return this.releaseLock(String(args.owner ?? ""));
      case "requestCancellation":
        return this.requestCancellation();
      case "isCancellationRequested":
        return this.isCancellationRequested();
      case "kvGet":
        return this.kvGet(String(args.key ?? ""));
      case "kvPut":
        return this.kvPut(String(args.key ?? ""), args.value, Number(args.ttlSeconds ?? 0));
      case "kvDelete":
        return this.kvDelete(String(args.key ?? ""));
      default:
        throw new Error(`Unknown DO op: ${op}`);
    }
  }
  // ── Job record ─────────────────────────────────────────────────────────
  async getJob() {
    return await this.state.storage.get(JOB_KEY) ?? null;
  }
  async saveJob(job) {
    await this.state.storage.put(JOB_KEY, job);
  }
  /**
   * Status transition + lifecycle event, atomic inside the DO. Callers
   * pass their last-known record; the DO re-reads the stored record and
   * merges the patch onto THAT (single-threaded = no lost updates).
   */
  async transition(callerRecord, nextStatus, patch) {
    const stored = await this.getJob() ?? callerRecord;
    const now = Date.now();
    const updated = {
      ...stored,
      ...patch,
      status: nextStatus,
      updatedAt: now,
      lastProgressAt: now
    };
    await this.saveJob(updated);
    const eventType = lifecycleEventTypeForStatus(nextStatus);
    if (eventType) {
      await this.appendEvents(updated, [
        {
          type: eventType,
          data: {
            status: nextStatus,
            attempt: updated.attempt,
            round: updated.currentRound,
            checkpointId: updated.checkpointId,
            ...updated.error ? { error: updated.error } : {}
          }
        }
      ]);
    }
    if (TERMINAL_STATUSES.has(nextStatus)) {
      const destructAt = Date.now() + 14 * 24 * 60 * 60 * 1e3;
      await this.state.storage.put(DESTRUCT_AT_KEY, destructAt);
      await this.state.storage.setAlarm(destructAt);
      if (this.sseSubscribers.size > 0) {
        for (const sub of this.sseSubscribers) {
          if (this.writeFrame(sub, this.doneFrame(updated))) {
            try {
              sub.ctl.close();
            } catch {
            }
          }
          this.sseSubscribers.delete(sub);
        }
        this.reapHeartbeat();
      }
    } else {
      await this.state.storage.setAlarm(Date.now() + WATCHDOG_TICK_MS);
    }
    return updated;
  }
  // ── Event log ───────────────────────────────────────────────────────────
  async appendEvents(job, entries) {
    if (entries.length === 0) return [];
    const stored = await this.getJob() ?? job;
    let seq = Number(await this.state.storage.get(EVENT_SEQ_KEY) ?? stored.lastEventSeq);
    const now = Date.now();
    const created = entries.map((e) => {
      seq += 1;
      return { seq, type: e.type, timestamp: now, data: e.data };
    });
    await Promise.all(created.map((e) => this.state.storage.put(eventKey(e.seq), e)));
    await this.state.storage.put(EVENT_SEQ_KEY, seq);
    stored.lastEventSeq = seq;
    stored.lastProgressAt = now;
    stored.updatedAt = now;
    await this.saveJob(stored);
    if (this.sseSubscribers.size > 0) {
      for (const ev of created) {
        this.broadcast(_AgentJobState.agentFrame(ev), ev.seq);
      }
    }
    const lock = await this.state.storage.get(LOCK_KEY);
    if (lock && lock.expiresAt > now) {
      await this.state.storage.put(LOCK_KEY, { owner: lock.owner, expiresAt: now + LOCK_TTL_MS });
    }
    const all = await this.listAllEvents();
    if (all.length > MAX_STORED_EVENTS2) {
      const excess = all.slice(0, all.length - MAX_STORED_EVENTS2);
      await this.state.storage.delete(excess.map((e) => eventKey(e.seq)));
    }
    return created;
  }
  async listAllEvents() {
    const map = await this.state.storage.list({ prefix: EVENT_PREFIX, limit: 5e3 });
    return [...map.values()].sort((a, b) => a.seq - b.seq);
  }
  async getEvents(afterSeq) {
    const map = await this.state.storage.list({
      prefix: EVENT_PREFIX,
      startAfter: eventKey(afterSeq),
      limit: MAX_STORED_EVENTS2
    });
    return [...map.values()].sort((a, b) => a.seq - b.seq);
  }
  // ── Lock / cancellation / dedup (all atomic single-writer state) ───────
  async acquireLock(owner, ttlSeconds) {
    const existing = await this.state.storage.get(LOCK_KEY);
    const now = Date.now();
    if (existing && existing.owner !== owner && existing.expiresAt > now) {
      return false;
    }
    await this.state.storage.put(LOCK_KEY, { owner, expiresAt: now + ttlSeconds * 1e3 });
    return true;
  }
  async releaseLock(owner) {
    const existing = await this.state.storage.get(LOCK_KEY);
    if (!existing || existing.owner === owner) {
      await this.state.storage.delete(LOCK_KEY);
    }
  }
  async requestCancellation() {
    await this.state.storage.put(CANCEL_KEY, "1");
  }
  async isCancellationRequested() {
    return await this.state.storage.get(CANCEL_KEY) === "1";
  }
  // ── Small generic KV (dedup marks etc.; NOT the workspace mirror) ──────
  async kvGet(key) {
    const wrapped = await this.state.storage.get(
      `kv:${key}`
    );
    if (!wrapped) return null;
    if (wrapped.expiresAt && wrapped.expiresAt <= Date.now()) {
      await this.state.storage.delete(`kv:${key}`);
      return null;
    }
    return wrapped.value;
  }
  async kvPut(key, value, ttlSeconds) {
    await this.state.storage.put(`kv:${key}`, {
      value,
      expiresAt: ttlSeconds > 0 ? Date.now() + ttlSeconds * 1e3 : 0
    });
  }
  async kvDelete(key) {
    await this.state.storage.delete(`kv:${key}`);
  }
};

// cloudflare/worker.ts
init_job_manager();

// cloudflare/continuation.ts
init_job_manager();
var SAFE_SLICE_DURATION_MS = 15e4;
var SAFE_ROUNDS_PER_SLICE = 3;
function shouldContinueInNextSlice(opts) {
  if (opts.roundsInSlice >= SAFE_ROUNDS_PER_SLICE) return true;
  if (Date.now() - opts.sliceStartedAt >= SAFE_SLICE_DURATION_MS) return true;
  return false;
}
async function checkpointAndEnqueueContinuation(env, job, state) {
  const nextSeq = job.checkpointSeq + 1;
  const checkpointId = `ckpt_${job.jobId}_${nextSeq}`;
  await saveCheckpoint(env, {
    checkpointId,
    seq: nextSeq,
    jobId: job.jobId,
    updatedAt: Date.now(),
    ...state
  });
  const checkpointedJob = await transitionJobStatus(env, job, "CHECKPOINTING", {
    checkpointId,
    checkpointSeq: nextSeq,
    currentRound: state.round
  });
  const queuedJob = await transitionJobStatus(env, checkpointedJob, "QUEUED", {
    checkpointId,
    checkpointSeq: nextSeq,
    attempt: checkpointedJob.attempt + 1
  });
  await appendJobEvents(env, queuedJob, [
    {
      type: "job.resumed",
      data: {
        checkpointId,
        seq: nextSeq,
        round: state.round,
        nextAttempt: queuedJob.attempt
      }
    }
  ]);
  await env.AGENT_QUEUE.send(
    {
      jobId: queuedJob.jobId,
      action: "continue",
      checkpointId,
      attempt: queuedJob.attempt
    },
    { delaySeconds: 1 }
  );
  return queuedJob;
}

// cloudflare/job-processor.ts
init_job_manager();

// node_modules/e2b/dist/index.mjs
var import_platform = __toESM(require_platform(), 1);

// node_modules/@connectrpc/connect/dist/esm/code.js
var Code;
(function(Code2) {
  Code2[Code2["Canceled"] = 1] = "Canceled";
  Code2[Code2["Unknown"] = 2] = "Unknown";
  Code2[Code2["InvalidArgument"] = 3] = "InvalidArgument";
  Code2[Code2["DeadlineExceeded"] = 4] = "DeadlineExceeded";
  Code2[Code2["NotFound"] = 5] = "NotFound";
  Code2[Code2["AlreadyExists"] = 6] = "AlreadyExists";
  Code2[Code2["PermissionDenied"] = 7] = "PermissionDenied";
  Code2[Code2["ResourceExhausted"] = 8] = "ResourceExhausted";
  Code2[Code2["FailedPrecondition"] = 9] = "FailedPrecondition";
  Code2[Code2["Aborted"] = 10] = "Aborted";
  Code2[Code2["OutOfRange"] = 11] = "OutOfRange";
  Code2[Code2["Unimplemented"] = 12] = "Unimplemented";
  Code2[Code2["Internal"] = 13] = "Internal";
  Code2[Code2["Unavailable"] = 14] = "Unavailable";
  Code2[Code2["DataLoss"] = 15] = "DataLoss";
  Code2[Code2["Unauthenticated"] = 16] = "Unauthenticated";
})(Code || (Code = {}));

// node_modules/@bufbuild/protobuf/dist/esm/is-message.js
function isMessage(arg, schema) {
  const isMessage2 = arg !== null && typeof arg == "object" && "$typeName" in arg && typeof arg.$typeName == "string";
  if (!isMessage2) {
    return false;
  }
  if (schema === void 0) {
    return true;
  }
  return schema.typeName === arg.$typeName;
}

// node_modules/@bufbuild/protobuf/dist/esm/descriptors.js
var ScalarType;
(function(ScalarType2) {
  ScalarType2[ScalarType2["DOUBLE"] = 1] = "DOUBLE";
  ScalarType2[ScalarType2["FLOAT"] = 2] = "FLOAT";
  ScalarType2[ScalarType2["INT64"] = 3] = "INT64";
  ScalarType2[ScalarType2["UINT64"] = 4] = "UINT64";
  ScalarType2[ScalarType2["INT32"] = 5] = "INT32";
  ScalarType2[ScalarType2["FIXED64"] = 6] = "FIXED64";
  ScalarType2[ScalarType2["FIXED32"] = 7] = "FIXED32";
  ScalarType2[ScalarType2["BOOL"] = 8] = "BOOL";
  ScalarType2[ScalarType2["STRING"] = 9] = "STRING";
  ScalarType2[ScalarType2["BYTES"] = 12] = "BYTES";
  ScalarType2[ScalarType2["UINT32"] = 13] = "UINT32";
  ScalarType2[ScalarType2["SFIXED32"] = 15] = "SFIXED32";
  ScalarType2[ScalarType2["SFIXED64"] = 16] = "SFIXED64";
  ScalarType2[ScalarType2["SINT32"] = 17] = "SINT32";
  ScalarType2[ScalarType2["SINT64"] = 18] = "SINT64";
})(ScalarType || (ScalarType = {}));

// node_modules/@bufbuild/protobuf/dist/esm/wire/varint.js
function varint64read() {
  const buf = this.buf;
  let pos = this.pos;
  let lo = 0;
  let hi = 0;
  for (let shift = 0; shift < 28; shift += 7) {
    const b = buf[pos++];
    lo |= (b & 127) << shift;
    if ((b & 128) == 0) {
      this.pos = pos;
      this.assertBounds();
      this.varint64Lo = lo;
      this.varint64Hi = hi;
      return;
    }
  }
  const middleByte = buf[pos++];
  lo |= (middleByte & 15) << 28;
  hi = (middleByte & 112) >> 4;
  if ((middleByte & 128) == 0) {
    this.pos = pos;
    this.assertBounds();
    this.varint64Lo = lo;
    this.varint64Hi = hi;
    return;
  }
  for (let shift = 3; shift <= 31; shift += 7) {
    const b = buf[pos++];
    hi |= (b & 127) << shift;
    if ((b & 128) == 0) {
      this.pos = pos;
      this.assertBounds();
      this.varint64Lo = lo;
      this.varint64Hi = hi;
      return;
    }
  }
  throw new Error("invalid varint");
}
var TWO_PWR_32_DBL = 4294967296;
function int64FromString(dec) {
  const minus = dec[0] === "-";
  if (minus) {
    dec = dec.slice(1);
  }
  const base = 1e6;
  let lowBits = 0;
  let highBits = 0;
  function add1e6digit(begin, end) {
    const digit1e6 = Number(dec.slice(begin, end));
    highBits *= base;
    lowBits = lowBits * base + digit1e6;
    if (lowBits >= TWO_PWR_32_DBL) {
      highBits = highBits + (lowBits / TWO_PWR_32_DBL | 0);
      lowBits = lowBits % TWO_PWR_32_DBL;
    }
  }
  add1e6digit(-24, -18);
  add1e6digit(-18, -12);
  add1e6digit(-12, -6);
  add1e6digit(-6);
  return minus ? negate(lowBits, highBits) : newBits(lowBits, highBits);
}
function int64ToString(lo, hi) {
  let bits = newBits(lo, hi);
  const negative = bits.hi & 2147483648;
  if (negative) {
    bits = negate(bits.lo, bits.hi);
  }
  const result = uInt64ToString(bits.lo, bits.hi);
  return negative ? "-" + result : result;
}
function uInt64ToString(lo, hi) {
  ({ lo, hi } = toUnsigned(lo, hi));
  if (hi <= 2097151) {
    return String(TWO_PWR_32_DBL * hi + lo);
  }
  const low = lo & 16777215;
  const mid = (lo >>> 24 | hi << 8) & 16777215;
  const high = hi >> 16 & 65535;
  let digitA = low + mid * 6777216 + high * 6710656;
  let digitB = mid + high * 8147497;
  let digitC = high * 2;
  const base = 1e7;
  if (digitA >= base) {
    digitB += Math.floor(digitA / base);
    digitA %= base;
  }
  if (digitB >= base) {
    digitC += Math.floor(digitB / base);
    digitB %= base;
  }
  return digitC.toString() + decimalFrom1e7WithLeadingZeros(digitB) + decimalFrom1e7WithLeadingZeros(digitA);
}
function toUnsigned(lo, hi) {
  return { lo: lo >>> 0, hi: hi >>> 0 };
}
function newBits(lo, hi) {
  return { lo: lo | 0, hi: hi | 0 };
}
function negate(lowBits, highBits) {
  highBits = ~highBits;
  if (lowBits) {
    lowBits = ~lowBits + 1;
  } else {
    highBits += 1;
  }
  return newBits(lowBits, highBits);
}
var decimalFrom1e7WithLeadingZeros = (digit1e7) => {
  const partial = String(digit1e7);
  return "0000000".slice(partial.length) + partial;
};
function varint32write(value, bytes) {
  if (value >>> 0 < 128) {
    bytes.push(value);
    return;
  }
  if (value >= 0) {
    while (value > 127) {
      bytes.push(value & 127 | 128);
      value = value >>> 7;
    }
    bytes.push(value);
  } else {
    for (let i = 0; i < 9; i++) {
      bytes.push(value & 127 | 128);
      value = value >> 7;
    }
    bytes.push(1);
  }
}
function varint32read() {
  let b = this.buf[this.pos++];
  if ((b & 128) === 0) {
    this.assertBounds();
    return b;
  }
  let result = b & 127;
  b = this.buf[this.pos++];
  result |= (b & 127) << 7;
  if ((b & 128) === 0) {
    this.assertBounds();
    return result;
  }
  b = this.buf[this.pos++];
  result |= (b & 127) << 14;
  if ((b & 128) === 0) {
    this.assertBounds();
    return result;
  }
  b = this.buf[this.pos++];
  result |= (b & 127) << 21;
  if ((b & 128) === 0) {
    this.assertBounds();
    return result;
  }
  b = this.buf[this.pos++];
  result |= (b & 15) << 28;
  for (let readBytes = 5; (b & 128) !== 0 && readBytes < 10; readBytes++)
    b = this.buf[this.pos++];
  if ((b & 128) !== 0)
    throw new Error("invalid varint");
  this.assertBounds();
  return result >>> 0;
}

// node_modules/@bufbuild/protobuf/dist/esm/proto-int64.js
var protoInt64 = /* @__PURE__ */ makeInt64Support();
function makeInt64Support() {
  const dv = new DataView(new ArrayBuffer(8));
  const ok = typeof BigInt === "function" && typeof dv.getBigInt64 === "function" && typeof dv.getBigUint64 === "function" && typeof dv.setBigInt64 === "function" && typeof dv.setBigUint64 === "function" && (!!globalThis.Deno || !!globalThis.Bun || typeof process != "object" || typeof process.env != "object" || process.env.BUF_BIGINT_DISABLE !== "1");
  if (ok) {
    const MIN = BigInt("-9223372036854775808");
    const MAX = BigInt("9223372036854775807");
    const UMIN = BigInt("0");
    const UMAX = BigInt("18446744073709551615");
    return {
      zero: BigInt(0),
      supported: true,
      parse(value) {
        const bi = typeof value == "bigint" ? value : BigInt(value);
        if (bi > MAX || bi < MIN) {
          throw new Error(`invalid int64: ${value}`);
        }
        return bi;
      },
      uParse(value) {
        const bi = typeof value == "bigint" ? value : BigInt(value);
        if (bi > UMAX || bi < UMIN) {
          throw new Error(`invalid uint64: ${value}`);
        }
        return bi;
      },
      enc(value) {
        dv.setBigInt64(0, this.parse(value), true);
        return {
          lo: dv.getInt32(0, true),
          hi: dv.getInt32(4, true)
        };
      },
      uEnc(value) {
        dv.setBigInt64(0, this.uParse(value), true);
        return {
          lo: dv.getInt32(0, true),
          hi: dv.getInt32(4, true)
        };
      },
      dec(lo, hi) {
        dv.setInt32(0, lo, true);
        dv.setInt32(4, hi, true);
        return dv.getBigInt64(0, true);
      },
      uDec(lo, hi) {
        dv.setInt32(0, lo, true);
        dv.setInt32(4, hi, true);
        return dv.getBigUint64(0, true);
      }
    };
  }
  return {
    zero: "0",
    supported: false,
    parse(value) {
      if (typeof value != "string") {
        value = value.toString();
      }
      assertInt64String(value);
      return value;
    },
    uParse(value) {
      if (typeof value != "string") {
        value = value.toString();
      }
      assertUInt64String(value);
      return value;
    },
    enc(value) {
      if (typeof value != "string") {
        value = value.toString();
      }
      assertInt64String(value);
      return int64FromString(value);
    },
    uEnc(value) {
      if (typeof value != "string") {
        value = value.toString();
      }
      assertUInt64String(value);
      return int64FromString(value);
    },
    dec(lo, hi) {
      return int64ToString(lo, hi);
    },
    uDec(lo, hi) {
      return uInt64ToString(lo, hi);
    }
  };
}
function assertInt64String(value) {
  if (!/^-?[0-9]+$/.test(value)) {
    throw new Error("invalid int64: " + value);
  }
}
function assertUInt64String(value) {
  if (!/^[0-9]+$/.test(value)) {
    throw new Error("invalid uint64: " + value);
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/scalar.js
function scalarZeroValue(type, longAsString) {
  switch (type) {
    case ScalarType.STRING:
      return "";
    case ScalarType.BOOL:
      return false;
    case ScalarType.DOUBLE:
    case ScalarType.FLOAT:
      return 0;
    case ScalarType.INT64:
    case ScalarType.UINT64:
    case ScalarType.SFIXED64:
    case ScalarType.FIXED64:
    case ScalarType.SINT64:
      return longAsString ? "0" : protoInt64.zero;
    case ScalarType.BYTES:
      return new Uint8Array(0);
    default:
      return 0;
  }
}
function isScalarZeroValue(type, value) {
  switch (type) {
    case ScalarType.BOOL:
      return value === false;
    case ScalarType.STRING:
      return value === "";
    case ScalarType.BYTES:
      return value instanceof Uint8Array && !value.byteLength;
    case ScalarType.DOUBLE:
    case ScalarType.FLOAT:
      return Object.is(value, 0);
    default:
      return value == 0;
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/unsafe.js
var IMPLICIT = 2;
var unsafeLocal = Symbol.for("reflect unsafe local");
function unsafeOneofCase(target, oneof) {
  const c = target[oneof.localName].case;
  if (c === void 0) {
    return c;
  }
  return oneof.fields.find((f) => f.localName === c);
}
function unsafeIsSet(target, field) {
  const name = field.localName;
  if (field.oneof) {
    return target[field.oneof.localName].case === name;
  }
  if (field.presence != IMPLICIT) {
    return target[name] !== void 0 && Object.prototype.hasOwnProperty.call(target, name);
  }
  switch (field.fieldKind) {
    case "list":
      return target[name].length > 0;
    case "map":
      return Object.keys(target[name]).length > 0;
    case "scalar":
      return !isScalarZeroValue(field.scalar, target[name]);
    case "enum":
      return target[name] !== field.enum.values[0].number;
  }
  throw new Error("message field with implicit presence");
}
function unsafeIsSetExplicit(target, localName) {
  return Object.prototype.hasOwnProperty.call(target, localName) && target[localName] !== void 0;
}
function unsafeGet(target, field) {
  if (field.oneof) {
    const oneof = target[field.oneof.localName];
    if (oneof.case === field.localName) {
      return oneof.value;
    }
    return void 0;
  }
  return target[field.localName];
}
function unsafeSet(target, field, value) {
  if (field.oneof) {
    target[field.oneof.localName] = {
      case: field.localName,
      value
    };
  } else {
    target[field.localName] = value;
  }
}
function setOwn(obj, key, value) {
  if (key === "__proto__") {
    Object.defineProperty(obj, "__proto__", {
      value,
      writable: true,
      enumerable: true,
      configurable: true
    });
  } else {
    obj[key] = value;
  }
}
function getOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : void 0;
}
function unsafeClear(target, field) {
  const name = field.localName;
  if (field.oneof) {
    const oneofLocalName = field.oneof.localName;
    if (target[oneofLocalName].case === name) {
      target[oneofLocalName] = { case: void 0 };
    }
  } else if (field.presence != IMPLICIT) {
    delete target[name];
  } else {
    switch (field.fieldKind) {
      case "map":
        target[name] = {};
        break;
      case "list":
        target[name] = [];
        break;
      case "enum":
        target[name] = field.enum.values[0].number;
        break;
      case "scalar":
        target[name] = scalarZeroValue(field.scalar, field.longAsString);
        break;
    }
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/guard.js
function isObject(arg) {
  return arg !== null && typeof arg == "object" && !Array.isArray(arg);
}
function isReflectList(arg, field) {
  var _a, _b, _c, _d;
  if (isObject(arg) && unsafeLocal in arg && "add" in arg && "field" in arg && typeof arg.field == "function") {
    if (field !== void 0) {
      const a = field;
      const b = arg.field();
      return a.listKind == b.listKind && a.scalar === b.scalar && ((_a = a.message) === null || _a === void 0 ? void 0 : _a.typeName) === ((_b = b.message) === null || _b === void 0 ? void 0 : _b.typeName) && ((_c = a.enum) === null || _c === void 0 ? void 0 : _c.typeName) === ((_d = b.enum) === null || _d === void 0 ? void 0 : _d.typeName);
    }
    return true;
  }
  return false;
}
function isReflectMap(arg, field) {
  var _a, _b, _c, _d;
  if (isObject(arg) && unsafeLocal in arg && "has" in arg && "field" in arg && typeof arg.field == "function") {
    if (field !== void 0) {
      const a = field, b = arg.field();
      return a.mapKey === b.mapKey && a.mapKind == b.mapKind && a.scalar === b.scalar && ((_a = a.message) === null || _a === void 0 ? void 0 : _a.typeName) === ((_b = b.message) === null || _b === void 0 ? void 0 : _b.typeName) && ((_c = a.enum) === null || _c === void 0 ? void 0 : _c.typeName) === ((_d = b.enum) === null || _d === void 0 ? void 0 : _d.typeName);
    }
    return true;
  }
  return false;
}
function isReflectMessage(arg, messageDesc2) {
  return isObject(arg) && unsafeLocal in arg && "desc" in arg && isObject(arg.desc) && arg.desc.kind === "message" && (messageDesc2 === void 0 || arg.desc.typeName == messageDesc2.typeName);
}

// node_modules/@bufbuild/protobuf/dist/esm/wkt/wrappers.js
function isWrapper(arg) {
  return isWrapperTypeName(arg.$typeName);
}
function isWrapperDesc(messageDesc2) {
  const f = messageDesc2.fields[0];
  return isWrapperTypeName(messageDesc2.typeName) && f !== void 0 && f.fieldKind == "scalar" && f.name == "value" && f.number == 1;
}
function hasCustomJsonRepresentation(desc) {
  switch (desc.typeName) {
    case "google.protobuf.Any":
    case "google.protobuf.Timestamp":
    case "google.protobuf.Duration":
    case "google.protobuf.FieldMask":
    case "google.protobuf.Struct":
    case "google.protobuf.Value":
    case "google.protobuf.ListValue":
      return true;
    default:
      return isWrapperDesc(desc);
  }
}
var wrapperTypeNames = /* @__PURE__ */ new Set([
  "google.protobuf.DoubleValue",
  "google.protobuf.FloatValue",
  "google.protobuf.Int64Value",
  "google.protobuf.UInt64Value",
  "google.protobuf.Int32Value",
  "google.protobuf.UInt32Value",
  "google.protobuf.BoolValue",
  "google.protobuf.StringValue",
  "google.protobuf.BytesValue"
]);
function isWrapperTypeName(name) {
  return wrapperTypeNames.has(name);
}

// node_modules/@bufbuild/protobuf/dist/esm/create.js
var EDITION_PROTO3 = 999;
var EDITION_PROTO2 = 998;
var IMPLICIT2 = 2;
function create(schema, init) {
  if (isMessage(init, schema)) {
    return init;
  }
  return compiledCreate(schema)(init);
}
var compiledCreates = /* @__PURE__ */ new WeakMap();
function compiledCreate(desc) {
  let compiled = compiledCreates.get(desc);
  if (compiled === void 0) {
    compiled = compileCreate(desc);
    compiledCreates.set(desc, compiled);
  }
  return compiled;
}
var INIT_SINGULAR = 0;
var INIT_LIST = 1;
var INIT_MAP = 2;
var INIT_ONEOF = 3;
function compileCreate(desc) {
  const typeName = desc.typeName;
  const { properties, prototype } = compileInitMessage(desc);
  return (init) => {
    let message;
    if (prototype !== void 0) {
      message = Object.create(prototype);
      message.$typeName = typeName;
    } else {
      message = { $typeName: typeName };
    }
    for (let i = 0; i < properties.length; i++) {
      const property = properties[i];
      const name = property.name;
      const initValue = init === null || init === void 0 ? void 0 : init[name];
      switch (property.kind) {
        case INIT_SINGULAR:
          if (initValue != null) {
            message[name] = property.convert !== void 0 ? property.convert(initValue) : initValue;
          } else if (property.constant !== void 0) {
            message[name] = property.constant;
          }
          break;
        case INIT_LIST:
          message[name] = property.convert !== void 0 && Array.isArray(initValue) ? initValue.map(property.convert) : initValue !== null && initValue !== void 0 ? initValue : [];
          break;
        case INIT_MAP:
          if (property.convert === void 0 || !isObject(initValue)) {
            message[name] = initValue !== null && initValue !== void 0 ? initValue : {};
          } else {
            const converted = {};
            const keys = Object.keys(initValue);
            for (let k = 0; k < keys.length; k++) {
              setOwn(converted, keys[k], property.convert(initValue[keys[k]]));
            }
            message[name] = converted;
          }
          break;
        case INIT_ONEOF: {
          const oneofValue = initValue;
          if ((oneofValue === null || oneofValue === void 0 ? void 0 : oneofValue.case) != null) {
            const convert = property.convert.get(oneofValue.case);
            if (convert !== void 0) {
              message[name] = {
                case: oneofValue.case,
                value: convert(oneofValue.value)
              };
              break;
            }
          }
          message[name] = { case: void 0 };
          break;
        }
      }
    }
    return message;
  };
}
function compileInitMessage(desc) {
  var _a, _b;
  const properties = [];
  const prototype = {};
  const usePrototype = needsPrototypeChain(desc);
  for (const member of desc.members) {
    const name = member.localName;
    if (member.kind == "oneof") {
      properties.push({
        name,
        kind: INIT_ONEOF,
        constant: void 0,
        convert: compileConvertOneof(member)
      });
      continue;
    }
    switch (member.fieldKind) {
      case "message": {
        properties.push({
          name,
          kind: INIT_SINGULAR,
          constant: void 0,
          convert: compileConvertMessage(member)
        });
        break;
      }
      case "list": {
        properties.push({
          name,
          kind: INIT_LIST,
          constant: void 0,
          convert: member.listKind == "message" ? (_a = compileConvertMessage(member)) !== null && _a !== void 0 ? _a : ((value) => value) : member.scalar == ScalarType.BYTES ? toU8Arr : void 0
        });
        break;
      }
      case "map": {
        properties.push({
          name,
          kind: INIT_MAP,
          constant: void 0,
          convert: member.mapKind == "message" ? (_b = compileConvertMessage(member)) !== null && _b !== void 0 ? _b : ((value) => value) : member.scalar == ScalarType.BYTES ? toU8Arr : void 0
        });
        break;
      }
      default: {
        const zeroValue = createZeroValue(member);
        properties.push({
          name,
          kind: INIT_SINGULAR,
          constant: member.presence == IMPLICIT2 ? zeroValue : void 0,
          convert: member.fieldKind == "scalar" && member.scalar == ScalarType.BYTES ? toU8Arr : void 0
        });
        if (usePrototype) {
          prototype[name] = zeroValue;
        }
        break;
      }
    }
  }
  return {
    properties,
    prototype: usePrototype ? prototype : void 0
  };
}
function compileConvertOneof(oneof) {
  const converters = /* @__PURE__ */ new Map();
  for (const field of oneof.fields) {
    let convert;
    if (field.fieldKind == "message") {
      convert = compileConvertMessage(field);
    } else if (field.fieldKind == "scalar" && field.scalar == ScalarType.BYTES) {
      convert = toU8Arr;
    }
    converters.set(field.localName, convert !== null && convert !== void 0 ? convert : ((value) => value));
  }
  return converters;
}
function compileConvertMessage(field) {
  if (field.fieldKind == "message" && !field.oneof && isWrapperDesc(field.message)) {
    return field.message.fields[0].scalar == ScalarType.BYTES ? toU8Arr : void 0;
  }
  if (field.message.typeName == "google.protobuf.Struct" && field.parent.typeName !== "google.protobuf.Value") {
    return void 0;
  }
  const messageDesc2 = field.message;
  let compiled;
  return (value) => {
    if (!isObject(value) || isMessage(value, messageDesc2)) {
      return value;
    }
    compiled !== null && compiled !== void 0 ? compiled : compiled = compiledCreate(messageDesc2);
    return compiled(value);
  };
}
function toU8Arr(value) {
  return Array.isArray(value) ? new Uint8Array(value) : value;
}
function needsPrototypeChain(desc) {
  switch (desc.file.edition) {
    case EDITION_PROTO3:
      return false;
    case EDITION_PROTO2:
      return true;
    default:
      return desc.fields.some((f) => f.presence != IMPLICIT2 && f.fieldKind != "message" && !f.oneof);
  }
}
function createZeroValue(field) {
  const defaultValue = field.getDefaultValue();
  if (defaultValue !== void 0) {
    return field.fieldKind == "scalar" && field.longAsString ? defaultValue.toString() : defaultValue;
  }
  return field.fieldKind == "scalar" ? scalarZeroValue(field.scalar, field.longAsString) : field.enum.values[0].number;
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/error.js
var errorNames = [
  "FieldValueInvalidError",
  "FieldListRangeError",
  "ForeignFieldError"
];
var FieldError = class extends Error {
  constructor(fieldOrOneof, message, name = "FieldValueInvalidError") {
    super(message);
    this.name = name;
    this.field = () => fieldOrOneof;
  }
};
function isFieldError(arg) {
  return arg instanceof Error && errorNames.includes(arg.name) && "field" in arg && typeof arg.field == "function";
}

// node_modules/@bufbuild/protobuf/dist/esm/wire/text-encoding.js
var te;
function configureTextEncoding(textEncoding) {
  var _a;
  te = Object.assign(Object.assign({}, textEncoding), { encodeUtf8Into: (_a = textEncoding.encodeUtf8Into) !== null && _a !== void 0 ? _a : emulateEncodeInto(textEncoding.encodeUtf8.bind(textEncoding)) });
}
function getTextEncoding() {
  if (!te) {
    const globals = globalThis;
    if (!globals.TextEncoder || !globals.TextDecoder) {
      throw new Error("encoding API missing: install TextEncoder and TextDecoder on globalThis");
    }
    const textEncoder = new globals.TextEncoder();
    const textDecoder = new globals.TextDecoder("utf-8", {
      ignoreBOM: true
    });
    let textDecoderStrict;
    const config = {
      encodeUtf8(text) {
        return textEncoder.encode(text);
      },
      decodeUtf8(bytes, strict) {
        if (strict) {
          if (!textDecoderStrict) {
            textDecoderStrict = new globals.TextDecoder("utf-8", {
              fatal: true,
              ignoreBOM: true
            });
          }
          return textDecoderStrict.decode(bytes);
        }
        return textDecoder.decode(bytes);
      },
      checkUtf8(text) {
        try {
          encodeURIComponent(text);
          return true;
        } catch (_) {
          return false;
        }
      }
    };
    if (textEncoder.encodeInto) {
      config.encodeUtf8Into = textEncoder.encodeInto.bind(textEncoder);
    }
    const nativeStringIsWellFormed = String.prototype.isWellFormed;
    if (nativeStringIsWellFormed) {
      config.checkUtf8 = (text) => {
        return nativeStringIsWellFormed.call(text);
      };
    }
    configureTextEncoding(config);
  }
  return te;
}
function emulateEncodeInto(encodeUtf8) {
  return (text, dest) => {
    const bytes = encodeUtf8(text);
    dest.set(bytes);
    return { written: bytes.byteLength };
  };
}

// node_modules/@bufbuild/protobuf/dist/esm/wire/binary-encoding.js
var WireType;
(function(WireType2) {
  WireType2[WireType2["Varint"] = 0] = "Varint";
  WireType2[WireType2["Bit64"] = 1] = "Bit64";
  WireType2[WireType2["LengthDelimited"] = 2] = "LengthDelimited";
  WireType2[WireType2["StartGroup"] = 3] = "StartGroup";
  WireType2[WireType2["EndGroup"] = 4] = "EndGroup";
  WireType2[WireType2["Bit32"] = 5] = "Bit32";
})(WireType || (WireType = {}));
var UINT32_MAX = 4294967295;
var INT32_MAX = 2147483647;
var INT32_MIN = -2147483648;
var BinaryWriter = class {
  constructor(encodeUtf8) {
    this.stackPos = [];
    this.encodeUtf8Into = encodeUtf8 ? emulateEncodeInto(encodeUtf8) : getTextEncoding().encodeUtf8Into;
    this.buffer = EMPTY_BUFFER;
    this.viewCache = EMPTY_VIEW;
    this.pos = 0;
  }
  ensureCapacity(size) {
    const required = this.pos + size;
    if (required > this.buffer.length) {
      let newLen = this.buffer.length || INITIAL_SIZE;
      while (newLen < required)
        newLen *= 2;
      const newBuf = new Uint8Array(newLen);
      if (this.pos > 0)
        newBuf.set(this.buffer);
      this.buffer = newBuf;
    }
  }
  /**
   * The DataView over `buffer`, rebuilt only if the buffer has grown since it
   * was last used.
   */
  view() {
    const bytes = this.buffer;
    const view = this.viewCache;
    if (view.byteLength === bytes.byteLength)
      return view;
    const newView = new DataView(bytes.buffer);
    this.viewCache = newView;
    return newView;
  }
  /**
   * Return all bytes written and reset this writer.
   */
  finish() {
    const result = this.buffer.slice(0, this.pos);
    this.pos = 0;
    this.stackPos = [];
    return result;
  }
  /**
   * Start a new fork for length-delimited data like a message
   * or a packed repeated field.
   *
   * Must be joined later with `join()`.
   */
  fork() {
    this.stackPos.push(this.pos);
    this.ensureCapacity(DEFAULT_LEN_PREFIX_SIZE);
    this.buffer[this.pos++] = 0;
    return this;
  }
  /**
   * Join the last fork. Write its length and bytes, then
   * return to the previous state.
   */
  join() {
    const forkPos = this.stackPos.pop();
    if (forkPos === void 0)
      throw new Error("invalid state, fork stack empty");
    const len = this.pos - forkPos - DEFAULT_LEN_PREFIX_SIZE;
    const lenPrefixSize = varint32Size(len);
    if (lenPrefixSize > DEFAULT_LEN_PREFIX_SIZE) {
      this.ensureCapacity(lenPrefixSize - DEFAULT_LEN_PREFIX_SIZE);
      this.buffer.copyWithin(forkPos + lenPrefixSize, forkPos + DEFAULT_LEN_PREFIX_SIZE, this.pos);
    }
    this.pos = forkPos;
    this.uint32(len);
    this.pos += len;
    return this;
  }
  /**
   * Writes a tag (field number and wire type).
   *
   * Equivalent to `uint32( (fieldNo << 3 | type) >>> 0 )`.
   *
   * Generated code should compute the tag ahead of time and call `uint32()`.
   */
  tag(fieldNo, type) {
    return this.uint32((fieldNo << 3 | type) >>> 0);
  }
  /**
   * Write a chunk of raw bytes.
   */
  raw(chunk) {
    this.ensureCapacity(chunk.length);
    this.buffer.set(chunk, this.pos);
    this.pos += chunk.length;
    return this;
  }
  /**
   * Write a `uint32` value, an unsigned 32 bit varint.
   */
  uint32(value) {
    assertUInt32(value);
    this.ensureCapacity(5);
    if (value < 128) {
      this.buffer[this.pos++] = value;
      return this;
    }
    while (value > 127) {
      this.buffer[this.pos++] = value & 127 | 128;
      value >>>= 7;
    }
    this.buffer[this.pos++] = value;
    return this;
  }
  /**
   * Write a `int32` value, a signed 32 bit varint.
   */
  int32(value) {
    assertInt32(value);
    if (value >= 0) {
      return this.uint32(value);
    }
    this.ensureCapacity(10);
    for (let i = 0; i < 9; i++) {
      this.buffer[this.pos++] = value & 127 | 128;
      value >>= 7;
    }
    this.buffer[this.pos++] = 1;
    return this;
  }
  /**
   * Write a `bool` value, a varint.
   */
  bool(value) {
    this.ensureCapacity(1);
    this.buffer[this.pos++] = value ? 1 : 0;
    return this;
  }
  /**
   * Write a `bytes` value, length-delimited arbitrary data.
   */
  bytes(value) {
    this.uint32(value.byteLength);
    return this.raw(value);
  }
  /**
   * Write a `string` value, length-delimited data converted to UTF-8 text.
   */
  string(value) {
    if (typeof value !== "string") {
      value = String(value);
    }
    const len = value.length;
    if (len <= ASCII_MAX_LENGTH) {
      this.ensureCapacity(len + 1);
      const ascii = this.buffer;
      let pos = this.pos;
      ascii[pos++] = len;
      let i = 0;
      for (; i < len; i++) {
        const code = value.charCodeAt(i);
        if (code > 127)
          break;
        ascii[pos++] = code;
      }
      if (i == len) {
        this.pos = pos;
        return this;
      }
    }
    this.ensureCapacity(len * 3 + 5);
    const lenPrefixSizeGuess = varint32Size(len);
    const buf = this.buffer;
    const start = this.pos;
    const { written } = this.encodeUtf8Into(value, buf.subarray(start + lenPrefixSizeGuess));
    const lenPrefixSize = varint32Size(written);
    if (lenPrefixSize != lenPrefixSizeGuess) {
      buf.copyWithin(start + lenPrefixSize, start + lenPrefixSizeGuess, start + lenPrefixSizeGuess + written);
    }
    this.uint32(written);
    this.pos += written;
    return this;
  }
  /**
   * Write a `float` value, 32-bit floating point number.
   */
  float(value) {
    assertFloat32(value);
    this.ensureCapacity(4);
    this.view().setFloat32(this.pos, value, true);
    this.pos += 4;
    return this;
  }
  /**
   * Write a `double` value, a 64-bit floating point number.
   */
  double(value) {
    this.ensureCapacity(8);
    this.view().setFloat64(this.pos, value, true);
    this.pos += 8;
    return this;
  }
  /**
   * Write a `fixed32` value, an unsigned, fixed-length 32-bit integer.
   */
  fixed32(value) {
    assertUInt32(value);
    this.ensureCapacity(4);
    this.view().setUint32(this.pos, value, true);
    this.pos += 4;
    return this;
  }
  /**
   * Write a `sfixed32` value, a signed, fixed-length 32-bit integer.
   */
  sfixed32(value) {
    assertInt32(value);
    this.ensureCapacity(4);
    this.view().setInt32(this.pos, value, true);
    this.pos += 4;
    return this;
  }
  /**
   * Write a `sint32` value, a signed, zigzag-encoded 32-bit varint.
   */
  sint32(value) {
    assertInt32(value);
    return this.uint32((value << 1 ^ value >> 31) >>> 0);
  }
  /**
   * Write a `sfixed64` value, a signed, fixed-length 64-bit integer.
   */
  sfixed64(value) {
    const tc = protoInt64.enc(value);
    this.ensureCapacity(8);
    const view = this.view();
    view.setInt32(this.pos, tc.lo, true);
    view.setInt32(this.pos + 4, tc.hi, true);
    this.pos += 8;
    return this;
  }
  /**
   * Write a `fixed64` value, an unsigned, fixed-length 64 bit integer.
   */
  fixed64(value) {
    const tc = protoInt64.uEnc(value);
    this.ensureCapacity(8);
    const view = this.view();
    view.setInt32(this.pos, tc.lo, true);
    view.setInt32(this.pos + 4, tc.hi, true);
    this.pos += 8;
    return this;
  }
  /**
   * Write a `int64` value, a signed 64-bit varint.
   */
  int64(value) {
    const tc = protoInt64.enc(value);
    return this.writeVarint64(tc.lo, tc.hi);
  }
  /**
   * Write a `sint64` value, a signed, zig-zag-encoded 64-bit varint.
   */
  sint64(value) {
    const tc = protoInt64.enc(value), sign = tc.hi >> 31, lo = tc.lo << 1 ^ sign, hi = (tc.hi << 1 | tc.lo >>> 31) ^ sign;
    return this.writeVarint64(lo, hi);
  }
  /**
   * Write a `uint64` value, an unsigned 64-bit varint.
   */
  uint64(value) {
    const tc = protoInt64.uEnc(value);
    return this.writeVarint64(tc.lo, tc.hi);
  }
  /**
   * Write a 64-bit varint directly into the buffer. Accepts the value as
   * split low/high 32-bit words.
   *
   * Ported from varint64write() to avoid the intermediate number[] buffer.
   * See https://github.com/protocolbuffers/protobuf/blob/8a71927d74a4ce34efe2d8769fda198f52d20d12/js/experimental/runtime/kernel/writer.js#L344
   */
  writeVarint64(lo, hi) {
    this.ensureCapacity(10);
    const buf = this.buffer;
    let pos = this.pos;
    for (let i = 0; i < 28; i = i + 7) {
      const shift = lo >>> i;
      const hasNext = !(shift >>> 7 == 0 && hi == 0);
      buf[pos++] = (hasNext ? shift | 128 : shift) & 255;
      if (!hasNext) {
        this.pos = pos;
        return this;
      }
    }
    const splitBits = lo >>> 28 & 15 | (hi & 7) << 4;
    const hasMoreBits = !(hi >> 3 == 0);
    buf[pos++] = (hasMoreBits ? splitBits | 128 : splitBits) & 255;
    if (!hasMoreBits) {
      this.pos = pos;
      return this;
    }
    for (let i = 3; i < 31; i = i + 7) {
      const shift = hi >>> i;
      const hasNext = !(shift >>> 7 == 0);
      buf[pos++] = (hasNext ? shift | 128 : shift) & 255;
      if (!hasNext) {
        this.pos = pos;
        return this;
      }
    }
    buf[pos++] = hi >>> 31 & 1;
    this.pos = pos;
    return this;
  }
};
var INITIAL_SIZE = 128;
var DEFAULT_LEN_PREFIX_SIZE = 1;
var EMPTY_BUFFER = new Uint8Array(0);
var EMPTY_VIEW = new DataView(EMPTY_BUFFER.buffer);
var ASCII_MAX_LENGTH = 32;
function varint32Size(value) {
  if (value < 128)
    return 1;
  if (value < 16384)
    return 2;
  if (value < 2097152)
    return 3;
  if (value < 268435456)
    return 4;
  return 5;
}
var BinaryReader = class {
  constructor(buf, decodeUtf8 = getTextEncoding().decodeUtf8) {
    this.decodeUtf8 = decodeUtf8;
    this.varint64Lo = 0;
    this.varint64Hi = 0;
    this.varint64 = varint64read;
    this.uint32 = varint32read;
    this.buf = buf;
    this.len = buf.length;
    this.pos = 0;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  /**
   * Reads a tag - field number and wire type. Tags are uint32 varints; values
   * that do not fit in uint32 are rejected.
   */
  tag() {
    const start = this.pos;
    const tag = this.uint32();
    const bytesRead = this.pos - start;
    if (bytesRead > 5 || bytesRead == 5 && this.buf[this.pos - 1] > 15) {
      throw new Error("illegal tag: varint overflows uint32");
    }
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNo <= 0 || wireType > 5) {
      throw new Error("illegal tag: field no " + fieldNo + " wire type " + wireType);
    }
    return [fieldNo, wireType];
  }
  /**
   * Skip one element and return the skipped data.
   *
   * When skipping StartGroup, provide the tags field number to check for
   * matching field number in the EndGroup tag. Recursion into nested groups
   * is guarded by the `recursionLimit` argument: When the limit is reached,
   * this method throws.
   */
  skip(wireType, fieldNo, recursionLimit = 100) {
    let start = this.pos;
    switch (wireType) {
      case WireType.Varint:
        while (this.buf[this.pos++] & 128) {
        }
        break;
      // @ts-ignore TS7029: Fallthrough case in switch -- ignore instead of expect-error for compiler settings without noFallthroughCasesInSwitch: true
      case WireType.Bit64:
        this.pos += 4;
      case WireType.Bit32:
        this.pos += 4;
        break;
      case WireType.LengthDelimited:
        let len = this.uint32();
        this.pos += len;
        break;
      case WireType.StartGroup:
        if (recursionLimit <= 0) {
          throw new Error("maximum recursion depth reached");
        }
        for (; ; ) {
          const [fn, wt] = this.tag();
          if (wt === WireType.EndGroup) {
            if (fieldNo !== void 0 && fn !== fieldNo) {
              throw new Error("invalid end group tag");
            }
            break;
          }
          this.skip(wt, fn, recursionLimit - 1);
        }
        break;
      default:
        throw new Error("cant skip wire type " + wireType);
    }
    this.assertBounds();
    return this.buf.subarray(start, this.pos);
  }
  /**
   * Throws error if position in byte array is out of range.
   */
  assertBounds() {
    if (this.pos > this.len)
      throw new RangeError("premature EOF");
  }
  /**
   * Read a `int32` field, a signed 32 bit varint.
   */
  int32() {
    return this.uint32() | 0;
  }
  /**
   * Read a `sint32` field, a signed, zigzag-encoded 32-bit varint.
   */
  sint32() {
    let zze = this.uint32();
    return zze >>> 1 ^ -(zze & 1);
  }
  /**
   * Read a `int64` field, a signed 64-bit varint.
   */
  int64() {
    this.varint64();
    return protoInt64.dec(this.varint64Lo, this.varint64Hi);
  }
  /**
   * Read a `uint64` field, an unsigned 64-bit varint.
   */
  uint64() {
    this.varint64();
    return protoInt64.uDec(this.varint64Lo, this.varint64Hi);
  }
  /**
   * Read a `sint64` field, a signed, zig-zag-encoded 64-bit varint.
   */
  sint64() {
    this.varint64();
    let lo = this.varint64Lo;
    let hi = this.varint64Hi;
    let s = -(lo & 1);
    lo = (lo >>> 1 | (hi & 1) << 31) ^ s;
    hi = hi >>> 1 ^ s;
    return protoInt64.dec(lo, hi);
  }
  /**
   * Read a `bool` field, a variant.
   */
  bool() {
    const b = this.buf[this.pos];
    if (b < 128) {
      this.pos++;
      return b !== 0;
    }
    this.varint64();
    return this.varint64Lo !== 0 || this.varint64Hi !== 0;
  }
  /**
   * Read a `fixed32` field, an unsigned, fixed-length 32-bit integer.
   */
  fixed32() {
    return this.view.getUint32((this.pos += 4) - 4, true);
  }
  /**
   * Read a `sfixed32` field, a signed, fixed-length 32-bit integer.
   */
  sfixed32() {
    return this.view.getInt32((this.pos += 4) - 4, true);
  }
  /**
   * Read a `fixed64` field, an unsigned, fixed-length 64 bit integer.
   */
  fixed64() {
    return protoInt64.uDec(this.sfixed32(), this.sfixed32());
  }
  /**
   * Read a `fixed64` field, a signed, fixed-length 64-bit integer.
   */
  sfixed64() {
    return protoInt64.dec(this.sfixed32(), this.sfixed32());
  }
  /**
   * Read a `float` field, 32-bit floating point number.
   */
  float() {
    return this.view.getFloat32((this.pos += 4) - 4, true);
  }
  /**
   * Read a `double` field, a 64-bit floating point number.
   */
  double() {
    return this.view.getFloat64((this.pos += 8) - 8, true);
  }
  /**
   * Read a `bytes` field, length-delimited arbitrary data.
   */
  bytes() {
    let len = this.uint32(), start = this.pos;
    this.pos += len;
    this.assertBounds();
    return this.buf.subarray(start, start + len);
  }
  /**
   * Read a `string` field, length-delimited data converted to UTF-8 text. If
   * `strict` is true, throw on invalid UTF-8 instead of substituting U+FFFD.
   */
  string(strict) {
    const len = this.uint32();
    const start = this.pos;
    this.pos += len;
    this.assertBounds();
    const buf = this.buf;
    if (len <= ASCII_MAX_LENGTH) {
      const codes = new Array(len);
      for (let i = 0; i < len; i++) {
        const byte = buf[start + i];
        if (byte > 127) {
          return this.decodeUtf8(buf.subarray(start, this.pos), strict);
        }
        codes[i] = byte;
      }
      return String.fromCharCode.apply(String, codes);
    }
    return this.decodeUtf8(buf.subarray(start, this.pos), strict);
  }
};
function assertInt32(arg) {
  if (typeof arg == "string") {
    arg = Number(arg);
  } else if (typeof arg != "number") {
    throw new Error("invalid int32: " + typeof arg);
  }
  if (!Number.isInteger(arg) || arg > INT32_MAX || arg < INT32_MIN)
    throw new Error("invalid int32: " + arg);
}
function assertUInt32(arg) {
  if (typeof arg == "string") {
    arg = Number(arg);
  } else if (typeof arg != "number") {
    throw new Error("invalid uint32: " + typeof arg);
  }
  if (!Number.isInteger(arg) || arg > UINT32_MAX || arg < 0)
    throw new Error("invalid uint32: " + arg);
}
function assertFloat32(arg) {
  if (typeof arg == "string") {
    const o = arg;
    arg = Number(arg);
    if (Number.isNaN(arg) && o !== "NaN") {
      throw new Error("invalid float32: " + o);
    }
  } else if (typeof arg != "number") {
    throw new Error("invalid float32: " + typeof arg);
  }
  if (!Number.isFinite(Math.fround(arg)) && Number.isFinite(arg)) {
    throw new Error("invalid float32: " + arg);
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/reflect-check.js
function checkField(field, value) {
  const check = field.fieldKind == "list" ? isReflectList(value, field) : field.fieldKind == "map" ? isReflectMap(value, field) : checkSingular(field, value);
  if (check === true) {
    return void 0;
  }
  let reason;
  switch (field.fieldKind) {
    case "list":
      reason = `expected ${formatReflectList(field)}, got ${formatVal(value)}`;
      break;
    case "map":
      reason = `expected ${formatReflectMap(field)}, got ${formatVal(value)}`;
      break;
    default: {
      reason = reasonSingular(field, value, check);
    }
  }
  return new FieldError(field, reason);
}
function checkListItem(field, index, value) {
  const check = checkSingular(field, value);
  if (check !== true) {
    return new FieldError(field, `list item #${index + 1}: ${reasonSingular(field, value, check)}`);
  }
  return void 0;
}
function checkMapEntry(field, key, value) {
  const checkKey = checkScalarValue(field.mapKey)(key);
  if (checkKey !== true) {
    return new FieldError(field, `invalid map key: ${reasonSingular({ scalar: field.mapKey }, key, checkKey)}`);
  }
  const checkVal = checkSingular(field, value);
  if (checkVal !== true) {
    return new FieldError(field, `map entry ${formatVal(key)}: ${reasonSingular(field, value, checkVal)}`);
  }
  return void 0;
}
function checkSingular(field, value) {
  if (field.scalar !== void 0) {
    return checkScalarValue(field.scalar)(value);
  }
  if (field.enum !== void 0) {
    if (field.enum.open) {
      return checkScalarValue(ScalarType.INT32)(value);
    }
    return field.enum.values.some((v) => v.number === value);
  }
  return isReflectMessage(value, field.message);
}
function checkScalarValue(scalar) {
  switch (scalar) {
    case ScalarType.DOUBLE:
      return (value) => typeof value == "number";
    case ScalarType.FLOAT:
      return (value) => {
        if (typeof value != "number") {
          return false;
        }
        if (!Number.isFinite(Math.fround(value)) && Number.isFinite(value)) {
          return `${value.toFixed()} out of range`;
        }
        return true;
      };
    case ScalarType.INT32:
    case ScalarType.SFIXED32:
    case ScalarType.SINT32:
      return (value) => {
        if (typeof value !== "number" || !Number.isInteger(value)) {
          return false;
        }
        if (value > INT32_MAX || value < INT32_MIN) {
          return `${value.toFixed()} out of range`;
        }
        return true;
      };
    case ScalarType.FIXED32:
    case ScalarType.UINT32:
      return (value) => {
        if (typeof value !== "number" || !Number.isInteger(value)) {
          return false;
        }
        if (value > UINT32_MAX || value < 0) {
          return `${value.toFixed()} out of range`;
        }
        return true;
      };
    case ScalarType.BOOL:
      return (value) => typeof value == "boolean";
    case ScalarType.STRING:
      return (value) => {
        if (typeof value != "string") {
          return false;
        }
        return getTextEncoding().checkUtf8(value) || "invalid UTF8";
      };
    case ScalarType.BYTES:
      return (value) => value instanceof Uint8Array;
    case ScalarType.INT64:
    case ScalarType.SFIXED64:
    case ScalarType.SINT64:
      return (value) => {
        if (typeof value == "bigint" || typeof value == "number" || typeof value == "string" && value.length > 0) {
          try {
            protoInt64.parse(value);
            return true;
          } catch (_) {
            return `${value} out of range`;
          }
        }
        return false;
      };
    case ScalarType.FIXED64:
    case ScalarType.UINT64:
      return (value) => {
        if (typeof value == "bigint" || typeof value == "number" || typeof value == "string" && value.length > 0) {
          try {
            protoInt64.uParse(value);
            return true;
          } catch (_) {
            return `${value} out of range`;
          }
        }
        return false;
      };
  }
}
function reasonSingular(field, val, details) {
  details = typeof details == "string" ? `: ${details}` : `, got ${formatVal(val)}`;
  if (field.scalar !== void 0) {
    return `expected ${scalarTypeDescription(field.scalar)}` + details;
  }
  if (field.enum !== void 0) {
    return `expected ${field.enum.toString()}` + details;
  }
  return `expected ${formatReflectMessage(field.message)}` + details;
}
function formatVal(val) {
  switch (typeof val) {
    case "object":
      if (val === null) {
        return "null";
      }
      if (val instanceof Uint8Array) {
        return `Uint8Array(${val.length})`;
      }
      if (Array.isArray(val)) {
        return `Array(${val.length})`;
      }
      if (isReflectList(val)) {
        return formatReflectList(val.field());
      }
      if (isReflectMap(val)) {
        return formatReflectMap(val.field());
      }
      if (isReflectMessage(val)) {
        return formatReflectMessage(val.desc);
      }
      if (isMessage(val)) {
        return `message ${val.$typeName}`;
      }
      return "object";
    case "string":
      return val.length > 30 ? "string" : `"${val.split('"').join('\\"')}"`;
    case "boolean":
      return String(val);
    case "number":
      return String(val);
    case "bigint":
      return String(val) + "n";
    default:
      return typeof val;
  }
}
function formatReflectMessage(desc) {
  return `ReflectMessage (${desc.typeName})`;
}
function formatReflectList(field) {
  switch (field.listKind) {
    case "message":
      return `ReflectList (${field.message.toString()})`;
    case "enum":
      return `ReflectList (${field.enum.toString()})`;
    case "scalar":
      return `ReflectList (${ScalarType[field.scalar]})`;
  }
}
function formatReflectMap(field) {
  switch (field.mapKind) {
    case "message":
      return `ReflectMap (${ScalarType[field.mapKey]}, ${field.message.toString()})`;
    case "enum":
      return `ReflectMap (${ScalarType[field.mapKey]}, ${field.enum.toString()})`;
    case "scalar":
      return `ReflectMap (${ScalarType[field.mapKey]}, ${ScalarType[field.scalar]})`;
  }
}
function scalarTypeDescription(scalar) {
  switch (scalar) {
    case ScalarType.STRING:
      return "string";
    case ScalarType.BOOL:
      return "boolean";
    case ScalarType.INT64:
    case ScalarType.SINT64:
    case ScalarType.SFIXED64:
      return "bigint (int64)";
    case ScalarType.UINT64:
    case ScalarType.FIXED64:
      return "bigint (uint64)";
    case ScalarType.BYTES:
      return "Uint8Array";
    case ScalarType.DOUBLE:
      return "number (float64)";
    case ScalarType.FLOAT:
      return "number (float32)";
    case ScalarType.FIXED32:
    case ScalarType.UINT32:
      return "number (uint32)";
    case ScalarType.INT32:
    case ScalarType.SFIXED32:
    case ScalarType.SINT32:
      return "number (int32)";
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/message.js
var NULL_VALUE = 0;
function localMessageMapper(field) {
  if (usesJsonRepresentation(field)) {
    return {
      toMessage: (local) => wktStructToReflect(local),
      toLocal: (message) => wktStructToLocal(message)
    };
  }
  if (field.fieldKind == "message" && !field.oneof && isWrapperDesc(field.message)) {
    const wrapperDesc = field.message;
    const valueLocalName = wrapperDesc.fields[0].localName;
    return {
      toMessage: (local) => {
        const message = create(wrapperDesc);
        if (local !== void 0) {
          message[valueLocalName] = local;
        }
        return message;
      },
      toLocal: (message) => message[valueLocalName]
    };
  }
  const childDesc = field.message;
  return {
    toMessage: (local) => local === void 0 ? create(childDesc) : local,
    toLocal: (message) => message
  };
}
function usesJsonRepresentation(field) {
  return field.message.typeName == "google.protobuf.Struct" && field.parent.typeName != "google.protobuf.Value";
}
function wktStructToReflect(json2) {
  const struct = {
    $typeName: "google.protobuf.Struct",
    fields: {}
  };
  if (isObject(json2)) {
    for (const k of Object.keys(json2)) {
      setOwn(struct.fields, k, wktValueToReflect(json2[k]));
    }
  }
  return struct;
}
function wktStructToLocal(val) {
  const json2 = {};
  for (const k of Object.keys(val.fields)) {
    setOwn(json2, k, wktValueToLocal(val.fields[k]));
  }
  return json2;
}
function wktValueToLocal(val) {
  switch (val.kind.case) {
    case "structValue":
      return wktStructToLocal(val.kind.value);
    case "listValue":
      return val.kind.value.values.map(wktValueToLocal);
    case "nullValue":
    case void 0:
      return null;
    default:
      return val.kind.value;
  }
}
function wktValueToReflect(json2) {
  const value = {
    $typeName: "google.protobuf.Value",
    kind: { case: void 0 }
  };
  switch (typeof json2) {
    case "number":
      value.kind = { case: "numberValue", value: json2 };
      break;
    case "string":
      value.kind = { case: "stringValue", value: json2 };
      break;
    case "boolean":
      value.kind = { case: "boolValue", value: json2 };
      break;
    case "object":
      if (json2 === null) {
        value.kind = { case: "nullValue", value: NULL_VALUE };
      } else if (Array.isArray(json2)) {
        const listValue = {
          $typeName: "google.protobuf.ListValue",
          values: []
        };
        if (Array.isArray(json2)) {
          for (const e of json2) {
            listValue.values.push(wktValueToReflect(e));
          }
        }
        value.kind = {
          case: "listValue",
          value: listValue
        };
      } else {
        value.kind = {
          case: "structValue",
          value: wktStructToReflect(json2)
        };
      }
      break;
  }
  return value;
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/reflect.js
function reflect(messageDesc2, message, check = true) {
  return new ReflectMessageImpl(messageDesc2, message, check);
}
var messageSortedFields = /* @__PURE__ */ new WeakMap();
var ReflectMessageImpl = class {
  get sortedFields() {
    const cached = messageSortedFields.get(this.desc);
    if (cached) {
      return cached;
    }
    const sortedFields = this.desc.fields.concat().sort((a, b) => a.number - b.number);
    messageSortedFields.set(this.desc, sortedFields);
    return sortedFields;
  }
  constructor(messageDesc2, message, check = true) {
    this.lists = /* @__PURE__ */ new Map();
    this.maps = /* @__PURE__ */ new Map();
    this.check = check;
    this.desc = messageDesc2;
    this.message = this[unsafeLocal] = message !== null && message !== void 0 ? message : create(messageDesc2);
    this.fields = messageDesc2.fields;
    this.oneofs = messageDesc2.oneofs;
    this.members = messageDesc2.members;
  }
  findNumber(number) {
    if (!this._fieldsByNumber) {
      this._fieldsByNumber = new Map(this.desc.fields.map((f) => [f.number, f]));
    }
    return this._fieldsByNumber.get(number);
  }
  oneofCase(oneof) {
    assertOwn(this.message, oneof);
    return unsafeOneofCase(this.message, oneof);
  }
  isSet(field) {
    assertOwn(this.message, field);
    return unsafeIsSet(this.message, field);
  }
  clear(field) {
    assertOwn(this.message, field);
    unsafeClear(this.message, field);
  }
  get(field) {
    assertOwn(this.message, field);
    const value = unsafeGet(this.message, field);
    switch (field.fieldKind) {
      case "list":
        let list = this.lists.get(field);
        if (!list || list[unsafeLocal] !== value) {
          this.lists.set(
            field,
            // biome-ignore lint/suspicious/noAssignInExpressions: no
            list = new ReflectListImpl(field, value, this.check)
          );
        }
        return list;
      case "map":
        let map = this.maps.get(field);
        if (!map || map[unsafeLocal] !== value) {
          this.maps.set(
            field,
            // biome-ignore lint/suspicious/noAssignInExpressions: no
            map = new ReflectMapImpl(field, value, this.check)
          );
        }
        return map;
      case "message":
        return messageToReflect(field, value, this.check);
      case "scalar":
        return value === void 0 ? scalarZeroValue(field.scalar, false) : longToReflect(field, value);
      case "enum":
        return value !== null && value !== void 0 ? value : field.enum.values[0].number;
    }
  }
  set(field, value) {
    assertOwn(this.message, field);
    if (this.check) {
      const err = checkField(field, value);
      if (err) {
        throw err;
      }
    }
    let local;
    if (field.fieldKind == "message") {
      local = messageToLocal(field, value);
    } else if (isReflectMap(value) || isReflectList(value)) {
      local = value[unsafeLocal];
    } else {
      local = longToLocal(field, value);
    }
    unsafeSet(this.message, field, local);
  }
  getUnknown() {
    return this.message.$unknown;
  }
  setUnknown(value) {
    this.message.$unknown = value;
  }
};
function assertOwn(owner, member) {
  if (member.parent.typeName !== owner.$typeName) {
    throw new FieldError(member, `cannot use ${member.toString()} with message ${owner.$typeName}`, "ForeignFieldError");
  }
}
var ReflectListImpl = class {
  field() {
    return this._field;
  }
  get size() {
    return this._arr.length;
  }
  constructor(field, unsafeInput, check) {
    this._field = field;
    this._arr = this[unsafeLocal] = unsafeInput;
    this.check = check;
  }
  get(index) {
    const item = this._arr[index];
    return item === void 0 ? void 0 : listItemToReflect(this._field, item, this.check);
  }
  set(index, item) {
    if (index < 0 || index >= this._arr.length) {
      throw new FieldError(this._field, `list item #${index + 1}: out of range`);
    }
    if (this.check) {
      const err = checkListItem(this._field, index, item);
      if (err) {
        throw err;
      }
    }
    this._arr[index] = listItemToLocal(this._field, item);
  }
  add(item) {
    if (this.check) {
      const err = checkListItem(this._field, this._arr.length, item);
      if (err) {
        throw err;
      }
    }
    this._arr.push(listItemToLocal(this._field, item));
    return void 0;
  }
  clear() {
    this._arr.splice(0, this._arr.length);
  }
  [Symbol.iterator]() {
    return this.values();
  }
  keys() {
    return this._arr.keys();
  }
  *values() {
    for (const item of this._arr) {
      yield listItemToReflect(this._field, item, this.check);
    }
  }
  *entries() {
    for (let i = 0; i < this._arr.length; i++) {
      yield [i, listItemToReflect(this._field, this._arr[i], this.check)];
    }
  }
};
var ReflectMapImpl = class {
  constructor(field, unsafeInput, check = true) {
    this.obj = this[unsafeLocal] = unsafeInput !== null && unsafeInput !== void 0 ? unsafeInput : {};
    this.check = check;
    this._field = field;
  }
  field() {
    return this._field;
  }
  set(key, value) {
    if (this.check) {
      const err = checkMapEntry(this._field, key, value);
      if (err) {
        throw err;
      }
    }
    setOwn(this.obj, mapKeyToLocal(key), mapValueToLocal(this._field, value));
    return this;
  }
  delete(key) {
    const k = mapKeyToLocal(key);
    const has = Object.prototype.hasOwnProperty.call(this.obj, k);
    if (has) {
      delete this.obj[k];
    }
    return has;
  }
  clear() {
    for (const key of Object.keys(this.obj)) {
      delete this.obj[key];
    }
  }
  get(key) {
    let val = getOwn(this.obj, mapKeyToLocal(key));
    if (val !== void 0) {
      val = mapValueToReflect(this._field, val, this.check);
    }
    return val;
  }
  has(key) {
    return Object.prototype.hasOwnProperty.call(this.obj, mapKeyToLocal(key));
  }
  *keys() {
    for (const objKey of Object.keys(this.obj)) {
      yield mapKeyToReflect(objKey, this._field.mapKey);
    }
  }
  *entries() {
    for (const objEntry of Object.entries(this.obj)) {
      yield [
        mapKeyToReflect(objEntry[0], this._field.mapKey),
        mapValueToReflect(this._field, objEntry[1], this.check)
      ];
    }
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  get size() {
    return Object.keys(this.obj).length;
  }
  *values() {
    for (const val of Object.values(this.obj)) {
      yield mapValueToReflect(this._field, val, this.check);
    }
  }
  forEach(callbackfn, thisArg) {
    for (const mapEntry of this.entries()) {
      callbackfn.call(thisArg, mapEntry[1], mapEntry[0], this);
    }
  }
};
function messageToLocal(field, value) {
  if (!isReflectMessage(value)) {
    return value;
  }
  if (isWrapper(value.message) && !field.oneof && field.fieldKind == "message") {
    return value.message.value;
  }
  if (value.desc.typeName == "google.protobuf.Struct" && field.parent.typeName != "google.protobuf.Value") {
    return wktStructToLocal(value.message);
  }
  return value.message;
}
function messageToReflect(field, value, check) {
  if (value !== void 0) {
    if (isWrapperDesc(field.message) && !field.oneof && field.fieldKind == "message") {
      value = {
        $typeName: field.message.typeName,
        value: longToReflect(field.message.fields[0], value)
      };
    } else if (field.message.typeName == "google.protobuf.Struct" && field.parent.typeName != "google.protobuf.Value" && isObject(value)) {
      value = wktStructToReflect(value);
    }
  }
  return new ReflectMessageImpl(field.message, value, check);
}
function listItemToLocal(field, value) {
  if (field.listKind == "message") {
    return messageToLocal(field, value);
  }
  return longToLocal(field, value);
}
function listItemToReflect(field, value, check) {
  if (field.listKind == "message") {
    return messageToReflect(field, value, check);
  }
  return longToReflect(field, value);
}
function mapValueToLocal(field, value) {
  if (field.mapKind == "message") {
    return messageToLocal(field, value);
  }
  return longToLocal(field, value);
}
function mapValueToReflect(field, value, check) {
  if (field.mapKind == "message") {
    return messageToReflect(field, value, check);
  }
  return value;
}
function mapKeyToLocal(key) {
  return typeof key == "string" || typeof key == "number" ? key : String(key);
}
function mapKeyToReflect(key, type) {
  switch (type) {
    case ScalarType.STRING:
      return key;
    case ScalarType.INT32:
    case ScalarType.FIXED32:
    case ScalarType.UINT32:
    case ScalarType.SFIXED32:
    case ScalarType.SINT32: {
      const n = Number.parseInt(key);
      if (Number.isFinite(n)) {
        return n;
      }
      break;
    }
    case ScalarType.BOOL:
      switch (key) {
        case "true":
          return true;
        case "false":
          return false;
      }
      break;
    case ScalarType.UINT64:
    case ScalarType.FIXED64:
      try {
        return protoInt64.uParse(key);
      } catch (_a) {
      }
      break;
    default:
      try {
        return protoInt64.parse(key);
      } catch (_b) {
      }
      break;
  }
  return key;
}
function longToReflect(field, value) {
  switch (field.scalar) {
    case ScalarType.INT64:
    case ScalarType.SFIXED64:
    case ScalarType.SINT64:
      if ("longAsString" in field && field.longAsString && typeof value == "string") {
        value = protoInt64.parse(value);
      }
      break;
    case ScalarType.FIXED64:
    case ScalarType.UINT64:
      if ("longAsString" in field && field.longAsString && typeof value == "string") {
        value = protoInt64.uParse(value);
      }
      break;
  }
  return value;
}
function longToLocal(field, value) {
  switch (field.scalar) {
    case ScalarType.INT64:
    case ScalarType.SFIXED64:
    case ScalarType.SINT64:
      if ("longAsString" in field && field.longAsString) {
        value = String(value);
      } else if (typeof value == "string" || typeof value == "number") {
        value = protoInt64.parse(value);
      }
      break;
    case ScalarType.FIXED64:
    case ScalarType.UINT64:
      if ("longAsString" in field && field.longAsString) {
        value = String(value);
      } else if (typeof value == "string" || typeof value == "number") {
        value = protoInt64.uParse(value);
      }
      break;
  }
  return value;
}

// node_modules/@bufbuild/protobuf/dist/esm/wire/base64-encoding.js
var nativeSetFromBase64 = Uint8Array.prototype.setFromBase64;
function base64Decode(base64Str) {
  const len = base64Str.length;
  let size = len - (len + 3 >> 2);
  if ((len & 3) == 0 && base64Str[len - 1] == "=") {
    size -= base64Str[len - 2] == "=" ? 2 : 1;
  }
  const bytes = new Uint8Array(size);
  let written = -1;
  if (nativeSetFromBase64) {
    try {
      const result = nativeSetFromBase64.call(bytes, base64Str);
      if (result.read == len) {
        written = result.written;
      }
    } catch (_a) {
    }
  }
  if (written < 0) {
    written = setFromBase64(bytes, base64Str);
  }
  return written == size ? bytes : bytes.subarray(0, written);
}
function setFromBase64(bytes, base64Str) {
  const table = getDecodeTable();
  let bytePos = 0, groupPos = 0, b, p = 0;
  for (let i = 0; i < base64Str.length; i++) {
    b = table[base64Str.charCodeAt(i)];
    if (b === void 0) {
      switch (base64Str[i]) {
        // @ts-ignore TS7029: Fallthrough case in switch -- ignore instead of expect-error for compiler settings without noFallthroughCasesInSwitch: true
        case "=":
          groupPos = 0;
        // reset state when padding found
        case "\n":
        case "\r":
        case "	":
        case " ":
          continue;
        // skip white-space, and padding
        default:
          throw Error("invalid base64 string");
      }
    }
    switch (groupPos) {
      case 0:
        p = b;
        groupPos = 1;
        break;
      case 1:
        bytes[bytePos++] = p << 2 | (b & 48) >> 4;
        p = b;
        groupPos = 2;
        break;
      case 2:
        bytes[bytePos++] = (p & 15) << 4 | (b & 60) >> 2;
        p = b;
        groupPos = 3;
        break;
      case 3:
        bytes[bytePos++] = (p & 3) << 6 | b;
        groupPos = 0;
        break;
    }
  }
  if (groupPos == 1)
    throw Error("invalid base64 string");
  return bytePos;
}
var nativeToBase64 = Uint8Array.prototype.toBase64;
var toBase64OptionsMap = {
  std: { alphabet: "base64", omitPadding: false },
  std_raw: { alphabet: "base64", omitPadding: true },
  url: { alphabet: "base64url", omitPadding: true }
};
function base64Encode(bytes, encoding = "std") {
  if (nativeToBase64) {
    return nativeToBase64.call(bytes, toBase64OptionsMap[encoding]);
  }
  const table = getEncodeTable(encoding);
  const pad = encoding == "std";
  let base64 = "", groupPos = 0, b, p = 0;
  for (let i = 0; i < bytes.length; i++) {
    b = bytes[i];
    switch (groupPos) {
      case 0:
        base64 += table[b >> 2];
        p = (b & 3) << 4;
        groupPos = 1;
        break;
      case 1:
        base64 += table[p | b >> 4];
        p = (b & 15) << 2;
        groupPos = 2;
        break;
      case 2:
        base64 += table[p | b >> 6];
        base64 += table[b & 63];
        groupPos = 0;
        break;
    }
  }
  if (groupPos) {
    base64 += table[p];
    if (pad) {
      base64 += "=";
      if (groupPos == 1)
        base64 += "=";
    }
  }
  return base64;
}
var encodeTableStd;
var encodeTableUrl;
var decodeTable;
function getEncodeTable(encoding) {
  if (!encodeTableStd) {
    encodeTableStd = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".split("");
    encodeTableUrl = encodeTableStd.slice(0, -2).concat("-", "_");
  }
  return encoding == "url" ? (
    // biome-ignore lint/style/noNonNullAssertion: TS fails to narrow down
    encodeTableUrl
  ) : encodeTableStd;
}
function getDecodeTable() {
  if (!decodeTable) {
    decodeTable = [];
    const encodeTable = getEncodeTable("std");
    for (let i = 0; i < encodeTable.length; i++)
      decodeTable[encodeTable[i].charCodeAt(0)] = i;
    decodeTable["-".charCodeAt(0)] = encodeTable.indexOf("+");
    decodeTable["_".charCodeAt(0)] = encodeTable.indexOf("/");
  }
  return decodeTable;
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/names.js
function protoCamelCase(snakeCase) {
  let capNext = false;
  const b = [];
  for (let i = 0; i < snakeCase.length; i++) {
    let c = snakeCase.charAt(i);
    switch (c) {
      case "_":
        capNext = true;
        break;
      case "0":
      case "1":
      case "2":
      case "3":
      case "4":
      case "5":
      case "6":
      case "7":
      case "8":
      case "9":
        b.push(c);
        capNext = false;
        break;
      default:
        if (capNext) {
          capNext = false;
          c = c.toUpperCase();
        }
        b.push(c);
        break;
    }
  }
  return b.join("");
}
function protoSnakeCase(lowerCamelCase) {
  return lowerCamelCase.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());
}
var reservedObjectProperties = /* @__PURE__ */ new Set([
  // names reserved by JavaScript
  "constructor",
  "toString",
  "toJSON",
  "valueOf"
]);
function safeObjectProperty(name) {
  return reservedObjectProperties.has(name) ? name + "$" : name;
}

// node_modules/@bufbuild/protobuf/dist/esm/codegenv2/restore-json-names.js
function restoreJsonNames(message) {
  for (const f of message.field) {
    if (!unsafeIsSetExplicit(f, "jsonName")) {
      f.jsonName = protoCamelCase(f.name);
    }
  }
  message.nestedType.forEach(restoreJsonNames);
}

// node_modules/@bufbuild/protobuf/dist/esm/wire/text-format.js
function parseTextFormatEnumValue(descEnum, value) {
  const enumValue = descEnum.values.find((v) => v.name === value);
  if (!enumValue) {
    throw new Error(`cannot parse ${descEnum} default value: ${value}`);
  }
  return enumValue.number;
}
function parseTextFormatScalarValue(type, value) {
  switch (type) {
    case ScalarType.STRING:
      return value;
    case ScalarType.BYTES: {
      const u = unescapeBytesDefaultValue(value);
      if (u === false) {
        throw new Error(`cannot parse ${ScalarType[type]} default value: ${value}`);
      }
      return u;
    }
    case ScalarType.INT64:
    case ScalarType.SFIXED64:
    case ScalarType.SINT64:
      return protoInt64.parse(value);
    case ScalarType.UINT64:
    case ScalarType.FIXED64:
      return protoInt64.uParse(value);
    case ScalarType.DOUBLE:
    case ScalarType.FLOAT:
      switch (value) {
        case "inf":
          return Number.POSITIVE_INFINITY;
        case "-inf":
          return Number.NEGATIVE_INFINITY;
        case "nan":
          return Number.NaN;
        default:
          return parseFloat(value);
      }
    case ScalarType.BOOL:
      return value === "true";
    case ScalarType.INT32:
    case ScalarType.UINT32:
    case ScalarType.SINT32:
    case ScalarType.FIXED32:
    case ScalarType.SFIXED32:
      return parseInt(value, 10);
  }
}
function unescapeBytesDefaultValue(str) {
  const b = [];
  const input = {
    tail: str,
    c: "",
    next() {
      if (this.tail.length == 0) {
        return false;
      }
      this.c = this.tail[0];
      this.tail = this.tail.substring(1);
      return true;
    },
    take(n) {
      if (this.tail.length >= n) {
        const r = this.tail.substring(0, n);
        this.tail = this.tail.substring(n);
        return r;
      }
      return false;
    }
  };
  while (input.next()) {
    switch (input.c) {
      case "\\":
        if (input.next()) {
          switch (input.c) {
            case "\\":
              b.push(input.c.charCodeAt(0));
              break;
            case "b":
              b.push(8);
              break;
            case "f":
              b.push(12);
              break;
            case "n":
              b.push(10);
              break;
            case "r":
              b.push(13);
              break;
            case "t":
              b.push(9);
              break;
            case "v":
              b.push(11);
              break;
            case "0":
            case "1":
            case "2":
            case "3":
            case "4":
            case "5":
            case "6":
            case "7": {
              const s = input.c;
              const t = input.take(2);
              if (t === false) {
                return false;
              }
              const n = parseInt(s + t, 8);
              if (Number.isNaN(n)) {
                return false;
              }
              b.push(n);
              break;
            }
            case "x": {
              const s = input.c;
              const t = input.take(2);
              if (t === false) {
                return false;
              }
              const n = parseInt(s + t, 16);
              if (Number.isNaN(n)) {
                return false;
              }
              b.push(n);
              break;
            }
            case "u": {
              const s = input.c;
              const t = input.take(4);
              if (t === false) {
                return false;
              }
              const n = parseInt(s + t, 16);
              if (Number.isNaN(n)) {
                return false;
              }
              const chunk = new Uint8Array(4);
              const view = new DataView(chunk.buffer);
              view.setInt32(0, n, true);
              b.push(chunk[0], chunk[1], chunk[2], chunk[3]);
              break;
            }
            case "U": {
              const s = input.c;
              const t = input.take(8);
              if (t === false) {
                return false;
              }
              const tc = protoInt64.uEnc(s + t);
              const chunk = new Uint8Array(8);
              const view = new DataView(chunk.buffer);
              view.setInt32(0, tc.lo, true);
              view.setInt32(4, tc.hi, true);
              b.push(chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7]);
              break;
            }
          }
        }
        break;
      default:
        b.push(input.c.charCodeAt(0));
    }
  }
  return new Uint8Array(b);
}

// node_modules/@bufbuild/protobuf/dist/esm/reflect/nested-types.js
function* nestedTypes(desc) {
  switch (desc.kind) {
    case "file":
      for (const message of desc.messages) {
        yield message;
        yield* nestedTypes(message);
      }
      yield* desc.enums;
      yield* desc.services;
      yield* desc.extensions;
      break;
    case "message":
      for (const message of desc.nestedMessages) {
        yield message;
        yield* nestedTypes(message);
      }
      yield* desc.nestedEnums;
      yield* desc.nestedExtensions;
      break;
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/registry.js
function createEmbeddedFileRegistry(fileDescriptorProto, resolve) {
  return buildFileRegistry([fileDescriptorProto, resolve]);
}
function buildFileRegistry(args, check) {
  const registry = createBaseRegistry();
  if (!args.length) {
    return registry;
  }
  if ("$typeName" in args[0] && args[0].$typeName == "google.protobuf.FileDescriptorSet") {
    for (const file of args[0].file) {
      check === null || check === void 0 ? void 0 : check(file);
      addFile(file, registry);
    }
    return registry;
  }
  if ("$typeName" in args[0]) {
    let recurseDeps = function(file) {
      const deps = [];
      for (const protoFileName of file.dependency) {
        if (registry.getFile(protoFileName) != void 0) {
          continue;
        }
        if (seen.has(protoFileName)) {
          continue;
        }
        const dep = resolve(protoFileName);
        if (!dep) {
          throw new Error(`Unable to resolve ${protoFileName}, imported by ${file.name}`);
        }
        if ("kind" in dep) {
          registry.addFile(dep, false, true);
        } else {
          seen.add(dep.name);
          deps.push(dep);
        }
      }
      return deps.concat(...deps.map(recurseDeps));
    };
    const input = args[0];
    const resolve = args[1];
    const seen = /* @__PURE__ */ new Set();
    for (const file of [input, ...recurseDeps(input)].reverse()) {
      check === null || check === void 0 ? void 0 : check(file);
      addFile(file, registry);
    }
  } else {
    for (const fileReg of args) {
      for (const file of fileReg.files) {
        registry.addFile(file);
      }
    }
  }
  return registry;
}
function createBaseRegistry() {
  const types = /* @__PURE__ */ new Map();
  const extendees = /* @__PURE__ */ new Map();
  const files = /* @__PURE__ */ new Map();
  return {
    kind: "registry",
    types,
    extendees,
    [Symbol.iterator]() {
      return types.values();
    },
    get files() {
      return files.values();
    },
    addFile(file, skipTypes, withDeps) {
      files.set(file.proto.name, file);
      if (!skipTypes) {
        for (const type of nestedTypes(file)) {
          this.add(type);
        }
      }
      if (withDeps) {
        for (const f of file.dependencies) {
          this.addFile(f, skipTypes, withDeps);
        }
      }
    },
    add(desc) {
      if (desc.kind == "extension") {
        let numberToExt = extendees.get(desc.extendee.typeName);
        if (!numberToExt) {
          extendees.set(
            desc.extendee.typeName,
            // biome-ignore lint/suspicious/noAssignInExpressions: no
            numberToExt = /* @__PURE__ */ new Map()
          );
        }
        numberToExt.set(desc.number, desc);
      }
      types.set(desc.typeName, desc);
    },
    get(typeName) {
      return types.get(typeName);
    },
    getFile(fileName) {
      return files.get(fileName);
    },
    getMessage(typeName) {
      const t = types.get(typeName);
      return (t === null || t === void 0 ? void 0 : t.kind) == "message" ? t : void 0;
    },
    getEnum(typeName) {
      const t = types.get(typeName);
      return (t === null || t === void 0 ? void 0 : t.kind) == "enum" ? t : void 0;
    },
    getExtension(typeName) {
      const t = types.get(typeName);
      return (t === null || t === void 0 ? void 0 : t.kind) == "extension" ? t : void 0;
    },
    getExtensionFor(extendee, no) {
      var _a;
      return (_a = extendees.get(extendee.typeName)) === null || _a === void 0 ? void 0 : _a.get(no);
    },
    getService(typeName) {
      const t = types.get(typeName);
      return (t === null || t === void 0 ? void 0 : t.kind) == "service" ? t : void 0;
    }
  };
}
var EDITION_PROTO22 = 998;
var EDITION_PROTO32 = 999;
var EDITION_UNSTABLE = 9999;
var TYPE_STRING = 9;
var TYPE_GROUP = 10;
var TYPE_MESSAGE = 11;
var TYPE_BYTES = 12;
var TYPE_ENUM = 14;
var LABEL_REPEATED = 3;
var LABEL_REQUIRED = 2;
var JS_STRING = 1;
var IDEMPOTENCY_UNKNOWN = 0;
var EXPLICIT = 1;
var IMPLICIT3 = 2;
var LEGACY_REQUIRED = 3;
var PACKED = 1;
var DELIMITED = 2;
var OPEN = 1;
var VERIFY = 2;
var maximumEdition = 1002;
var featureDefaults = {
  // EDITION_PROTO2
  998: {
    fieldPresence: 1,
    // EXPLICIT,
    enumType: 2,
    // CLOSED,
    repeatedFieldEncoding: 2,
    // EXPANDED,
    utf8Validation: 3,
    // NONE,
    messageEncoding: 1,
    // LENGTH_PREFIXED,
    jsonFormat: 2,
    // LEGACY_BEST_EFFORT,
    enforceNamingStyle: 2,
    // STYLE_LEGACY,
    defaultSymbolVisibility: 1,
    // EXPORT_ALL,
    enforceProtoLimits: 1
    // LEGACY_NO_EXPLICIT_LIMITS,
  },
  // EDITION_PROTO3
  999: {
    fieldPresence: 2,
    // IMPLICIT,
    enumType: 1,
    // OPEN,
    repeatedFieldEncoding: 1,
    // PACKED,
    utf8Validation: 2,
    // VERIFY,
    messageEncoding: 1,
    // LENGTH_PREFIXED,
    jsonFormat: 1,
    // ALLOW,
    enforceNamingStyle: 2,
    // STYLE_LEGACY,
    defaultSymbolVisibility: 1,
    // EXPORT_ALL,
    enforceProtoLimits: 1
    // LEGACY_NO_EXPLICIT_LIMITS,
  },
  // EDITION_2023
  1e3: {
    fieldPresence: 1,
    // EXPLICIT,
    enumType: 1,
    // OPEN,
    repeatedFieldEncoding: 1,
    // PACKED,
    utf8Validation: 2,
    // VERIFY,
    messageEncoding: 1,
    // LENGTH_PREFIXED,
    jsonFormat: 1,
    // ALLOW,
    enforceNamingStyle: 2,
    // STYLE_LEGACY,
    defaultSymbolVisibility: 1,
    // EXPORT_ALL,
    enforceProtoLimits: 1
    // LEGACY_NO_EXPLICIT_LIMITS,
  },
  // EDITION_2024
  1001: {
    fieldPresence: 1,
    // EXPLICIT,
    enumType: 1,
    // OPEN,
    repeatedFieldEncoding: 1,
    // PACKED,
    utf8Validation: 2,
    // VERIFY,
    messageEncoding: 1,
    // LENGTH_PREFIXED,
    jsonFormat: 1,
    // ALLOW,
    enforceNamingStyle: 1,
    // STYLE2024,
    defaultSymbolVisibility: 2,
    // EXPORT_TOP_LEVEL,
    enforceProtoLimits: 1
    // LEGACY_NO_EXPLICIT_LIMITS,
  },
  // EDITION_2026
  1002: {
    fieldPresence: 1,
    // EXPLICIT,
    enumType: 1,
    // OPEN,
    repeatedFieldEncoding: 1,
    // PACKED,
    utf8Validation: 2,
    // VERIFY,
    messageEncoding: 1,
    // LENGTH_PREFIXED,
    jsonFormat: 1,
    // ALLOW,
    enforceNamingStyle: 3,
    // STYLE2026,
    defaultSymbolVisibility: 4,
    // STRICT,
    enforceProtoLimits: 2
    // PROTO_LIMITS2026,
  }
};
function addFile(proto2, reg) {
  var _a, _b;
  const file = {
    kind: "file",
    proto: proto2,
    deprecated: (_b = (_a = proto2.options) === null || _a === void 0 ? void 0 : _a.deprecated) !== null && _b !== void 0 ? _b : false,
    edition: getFileEdition(proto2),
    name: proto2.name.replace(/\.proto$/, ""),
    dependencies: findFileDependencies(proto2, reg),
    enums: [],
    messages: [],
    extensions: [],
    services: [],
    toString() {
      return `file ${proto2.name}`;
    }
  };
  const mapEntriesStore = /* @__PURE__ */ new Map();
  const mapEntries = {
    get(typeName) {
      return mapEntriesStore.get(typeName);
    },
    add(desc) {
      var _a2;
      assert(((_a2 = desc.proto.options) === null || _a2 === void 0 ? void 0 : _a2.mapEntry) === true);
      mapEntriesStore.set(desc.typeName, desc);
    }
  };
  for (const enumProto of proto2.enumType) {
    addEnum(enumProto, file, void 0, reg);
  }
  for (const messageProto of proto2.messageType) {
    addMessage(messageProto, file, void 0, reg, mapEntries);
  }
  for (const serviceProto of proto2.service) {
    addService(serviceProto, file, reg);
  }
  addExtensions(file, reg);
  for (const mapEntry of mapEntriesStore.values()) {
    addFields(mapEntry, reg, mapEntries);
  }
  for (const message of file.messages) {
    addFields(message, reg, mapEntries);
    addExtensions(message, reg);
  }
  reg.addFile(file, true);
}
function addExtensions(desc, reg) {
  switch (desc.kind) {
    case "file":
      for (const proto2 of desc.proto.extension) {
        const ext = newField(proto2, desc, reg);
        desc.extensions.push(ext);
        reg.add(ext);
      }
      break;
    case "message":
      for (const proto2 of desc.proto.extension) {
        const ext = newField(proto2, desc, reg);
        desc.nestedExtensions.push(ext);
        reg.add(ext);
      }
      for (const message of desc.nestedMessages) {
        addExtensions(message, reg);
      }
      break;
  }
}
function addFields(message, reg, mapEntries) {
  const allOneofs = message.proto.oneofDecl.map((proto2) => newOneof(proto2, message));
  const oneofsSeen = /* @__PURE__ */ new Set();
  for (const proto2 of message.proto.field) {
    const oneof = findOneof(proto2, allOneofs);
    const field = newField(proto2, message, reg, oneof, mapEntries);
    message.fields.push(field);
    message.field[field.localName] = field;
    if (oneof === void 0) {
      message.members.push(field);
    } else {
      oneof.fields.push(field);
      if (!oneofsSeen.has(oneof)) {
        oneofsSeen.add(oneof);
        message.members.push(oneof);
      }
    }
  }
  for (const oneof of allOneofs.filter((o) => oneofsSeen.has(o))) {
    message.oneofs.push(oneof);
  }
  for (const child of message.nestedMessages) {
    addFields(child, reg, mapEntries);
  }
}
function addEnum(proto2, file, parent, reg) {
  var _a, _b, _c, _d, _e, _f, _g;
  var _h, _j;
  const sharedPrefix = findEnumSharedPrefix(proto2.name, proto2.value);
  const desc = {
    kind: "enum",
    proto: proto2,
    deprecated: (_b = (_a = proto2.options) === null || _a === void 0 ? void 0 : _a.deprecated) !== null && _b !== void 0 ? _b : false,
    file,
    parent,
    open: true,
    name: proto2.name,
    typeName: makeTypeName(proto2, parent, file),
    value: {},
    values: [],
    sharedPrefix,
    toString() {
      return `enum ${this.typeName}`;
    }
  };
  desc.open = isEnumOpen(desc);
  reg.add(desc);
  for (const p of proto2.value) {
    const name = p.name;
    const value = {
      kind: "enum_value",
      proto: p,
      deprecated: (_d = (_c = p.options) === null || _c === void 0 ? void 0 : _c.deprecated) !== null && _d !== void 0 ? _d : false,
      parent: desc,
      name,
      localName: safeObjectProperty(sharedPrefix == void 0 ? name : name.substring(sharedPrefix.length)),
      number: p.number,
      jsonName: (_e = findEnumValueJsonName(p)) !== null && _e !== void 0 ? _e : name,
      toString() {
        return `enum value ${desc.typeName}.${name}`;
      }
    };
    desc.values.push(value);
    (_f = (_h = desc.value)[_j = p.number]) !== null && _f !== void 0 ? _f : _h[_j] = value;
  }
  ((_g = parent === null || parent === void 0 ? void 0 : parent.nestedEnums) !== null && _g !== void 0 ? _g : file.enums).push(desc);
}
function addMessage(proto2, file, parent, reg, mapEntries) {
  var _a, _b, _c, _d;
  const desc = {
    kind: "message",
    proto: proto2,
    deprecated: (_b = (_a = proto2.options) === null || _a === void 0 ? void 0 : _a.deprecated) !== null && _b !== void 0 ? _b : false,
    file,
    parent,
    name: proto2.name,
    typeName: makeTypeName(proto2, parent, file),
    fields: [],
    field: {},
    oneofs: [],
    members: [],
    nestedEnums: [],
    nestedMessages: [],
    nestedExtensions: [],
    toString() {
      return `message ${this.typeName}`;
    }
  };
  if (((_c = proto2.options) === null || _c === void 0 ? void 0 : _c.mapEntry) === true) {
    mapEntries.add(desc);
  } else {
    ((_d = parent === null || parent === void 0 ? void 0 : parent.nestedMessages) !== null && _d !== void 0 ? _d : file.messages).push(desc);
    reg.add(desc);
  }
  for (const enumProto of proto2.enumType) {
    addEnum(enumProto, file, desc, reg);
  }
  for (const messageProto of proto2.nestedType) {
    addMessage(messageProto, file, desc, reg, mapEntries);
  }
}
function addService(proto2, file, reg) {
  var _a, _b;
  const desc = {
    kind: "service",
    proto: proto2,
    deprecated: (_b = (_a = proto2.options) === null || _a === void 0 ? void 0 : _a.deprecated) !== null && _b !== void 0 ? _b : false,
    file,
    name: proto2.name,
    typeName: makeTypeName(proto2, void 0, file),
    methods: [],
    method: {},
    toString() {
      return `service ${this.typeName}`;
    }
  };
  file.services.push(desc);
  reg.add(desc);
  for (const methodProto of proto2.method) {
    const method = newMethod(methodProto, desc, reg);
    desc.methods.push(method);
    desc.method[method.localName] = method;
  }
}
function newMethod(proto2, parent, reg) {
  var _a, _b, _c, _d;
  let methodKind;
  if (proto2.clientStreaming && proto2.serverStreaming) {
    methodKind = "bidi_streaming";
  } else if (proto2.clientStreaming) {
    methodKind = "client_streaming";
  } else if (proto2.serverStreaming) {
    methodKind = "server_streaming";
  } else {
    methodKind = "unary";
  }
  const input = reg.getMessage(trimLeadingDot(proto2.inputType));
  const output = reg.getMessage(trimLeadingDot(proto2.outputType));
  assert(input, `invalid MethodDescriptorProto: input_type ${proto2.inputType} not found`);
  assert(output, `invalid MethodDescriptorProto: output_type ${proto2.inputType} not found`);
  const name = proto2.name;
  return {
    kind: "rpc",
    proto: proto2,
    deprecated: (_b = (_a = proto2.options) === null || _a === void 0 ? void 0 : _a.deprecated) !== null && _b !== void 0 ? _b : false,
    parent,
    name,
    localName: safeObjectProperty(name.length ? safeObjectProperty(name[0].toLowerCase() + name.substring(1)) : name),
    methodKind,
    input,
    output,
    idempotency: (_d = (_c = proto2.options) === null || _c === void 0 ? void 0 : _c.idempotencyLevel) !== null && _d !== void 0 ? _d : IDEMPOTENCY_UNKNOWN,
    toString() {
      return `rpc ${parent.typeName}.${name}`;
    }
  };
}
function newOneof(proto2, parent) {
  return {
    kind: "oneof",
    proto: proto2,
    deprecated: false,
    parent,
    fields: [],
    name: proto2.name,
    localName: safeObjectProperty(protoCamelCase(proto2.name)),
    toString() {
      return `oneof ${parent.typeName}.${this.name}`;
    }
  };
}
function newField(proto2, parentOrFile, reg, oneof, mapEntries) {
  var _a, _b, _c;
  const isExtension = mapEntries === void 0;
  const field = {
    kind: "field",
    proto: proto2,
    deprecated: (_b = (_a = proto2.options) === null || _a === void 0 ? void 0 : _a.deprecated) !== null && _b !== void 0 ? _b : false,
    name: proto2.name,
    number: proto2.number,
    scalar: void 0,
    message: void 0,
    enum: void 0,
    presence: getFieldPresence(proto2, oneof, isExtension, parentOrFile),
    utf8Validation: isUtf8Validated(proto2, parentOrFile),
    listKind: void 0,
    mapKind: void 0,
    mapKey: void 0,
    delimitedEncoding: void 0,
    packed: void 0,
    longAsString: false,
    getDefaultValue: void 0
  };
  let toStr;
  if (isExtension) {
    const file = parentOrFile.kind == "file" ? parentOrFile : parentOrFile.file;
    const parent = parentOrFile.kind == "file" ? void 0 : parentOrFile;
    const typeName = makeTypeName(proto2, parent, file);
    field.kind = "extension";
    field.file = file;
    field.parent = parent;
    field.oneof = void 0;
    field.typeName = typeName;
    field.jsonName = `[${typeName}]`;
    toStr = () => `extension ${typeName}`;
    const extendee = reg.getMessage(trimLeadingDot(proto2.extendee));
    assert(extendee, `invalid FieldDescriptorProto: extendee ${proto2.extendee} not found`);
    field.extendee = extendee;
  } else {
    const parent = parentOrFile;
    assert(parent.kind == "message");
    field.parent = parent;
    field.oneof = oneof;
    field.localName = oneof ? protoCamelCase(proto2.name) : safeObjectProperty(protoCamelCase(proto2.name));
    field.jsonName = proto2.jsonName;
    toStr = () => `field ${parent.typeName}.${proto2.name}`;
  }
  Object.defineProperty(field, "toString", {
    value: toStr,
    writable: true,
    enumerable: true,
    configurable: true
  });
  const label = proto2.label;
  const type = proto2.type;
  const jstype = (_c = proto2.options) === null || _c === void 0 ? void 0 : _c.jstype;
  if (label === LABEL_REPEATED) {
    const mapEntry = type == TYPE_MESSAGE ? mapEntries === null || mapEntries === void 0 ? void 0 : mapEntries.get(trimLeadingDot(proto2.typeName)) : void 0;
    if (mapEntry) {
      field.fieldKind = "map";
      const { key, value } = findMapEntryFields(mapEntry);
      field.mapKey = key.scalar;
      field.mapKind = value.fieldKind;
      field.message = value.message;
      field.delimitedEncoding = false;
      field.enum = value.enum;
      field.scalar = value.scalar;
      return field;
    }
    field.fieldKind = "list";
    switch (type) {
      case TYPE_MESSAGE:
      case TYPE_GROUP:
        field.listKind = "message";
        field.message = reg.getMessage(trimLeadingDot(proto2.typeName));
        assert(field.message);
        field.delimitedEncoding = isDelimitedEncoding(proto2, parentOrFile);
        break;
      case TYPE_ENUM:
        field.listKind = "enum";
        field.enum = reg.getEnum(trimLeadingDot(proto2.typeName));
        assert(field.enum);
        break;
      default:
        field.listKind = "scalar";
        field.scalar = type;
        field.longAsString = jstype == JS_STRING;
        break;
    }
    field.packed = isPackedField(proto2, parentOrFile);
    return field;
  }
  switch (type) {
    case TYPE_MESSAGE:
    case TYPE_GROUP:
      field.fieldKind = "message";
      field.message = reg.getMessage(trimLeadingDot(proto2.typeName));
      assert(field.message, `invalid FieldDescriptorProto: type_name ${proto2.typeName} not found`);
      field.delimitedEncoding = isDelimitedEncoding(proto2, parentOrFile);
      field.getDefaultValue = () => void 0;
      break;
    case TYPE_ENUM: {
      const enumeration = reg.getEnum(trimLeadingDot(proto2.typeName));
      assert(enumeration !== void 0, `invalid FieldDescriptorProto: type_name ${proto2.typeName} not found`);
      field.fieldKind = "enum";
      field.enum = reg.getEnum(trimLeadingDot(proto2.typeName));
      field.getDefaultValue = () => {
        return unsafeIsSetExplicit(proto2, "defaultValue") ? parseTextFormatEnumValue(enumeration, proto2.defaultValue) : void 0;
      };
      break;
    }
    default: {
      field.fieldKind = "scalar";
      field.scalar = type;
      field.longAsString = jstype == JS_STRING;
      field.getDefaultValue = () => {
        return unsafeIsSetExplicit(proto2, "defaultValue") ? parseTextFormatScalarValue(type, proto2.defaultValue) : void 0;
      };
      break;
    }
  }
  return field;
}
function getFileEdition(proto2) {
  switch (proto2.syntax) {
    case "":
    case "proto2":
      return EDITION_PROTO22;
    case "proto3":
      return EDITION_PROTO32;
    case "editions":
      if (proto2.edition === EDITION_UNSTABLE) {
        return maximumEdition;
      }
      if (proto2.edition in featureDefaults) {
        return proto2.edition;
      }
      throw new Error(`${proto2.name}: unsupported edition`);
    default:
      throw new Error(`${proto2.name}: unsupported syntax "${proto2.syntax}"`);
  }
}
function findFileDependencies(proto2, reg) {
  return proto2.dependency.map((wantName) => {
    const dep = reg.getFile(wantName);
    if (!dep) {
      throw new Error(`Cannot find ${wantName}, imported by ${proto2.name}`);
    }
    return dep;
  });
}
function findEnumSharedPrefix(enumName, values) {
  const prefix = camelToSnakeCase(enumName) + "_";
  for (const value of values) {
    if (!value.name.toLowerCase().startsWith(prefix)) {
      return void 0;
    }
    const shortName = value.name.substring(prefix.length);
    if (shortName.length == 0) {
      return void 0;
    }
    if (/^\d/.test(shortName)) {
      return void 0;
    }
  }
  return prefix;
}
function findEnumValueJsonName(proto2) {
  var _a, _b;
  const extensionNumber = 998;
  const fieldNumber = 1;
  let jsonName;
  for (const uf of (_b = (_a = proto2.options) === null || _a === void 0 ? void 0 : _a.$unknown) !== null && _b !== void 0 ? _b : []) {
    if (uf.no !== extensionNumber || uf.wireType !== WireType.LengthDelimited) {
      continue;
    }
    const reader = new BinaryReader(new BinaryReader(uf.data).bytes());
    while (reader.pos < reader.len) {
      const [no, wireType] = reader.tag();
      if (no === fieldNumber && wireType === WireType.LengthDelimited) {
        jsonName = reader.string();
      } else {
        reader.skip(wireType, no);
      }
    }
  }
  return jsonName;
}
function camelToSnakeCase(camel) {
  return (camel.substring(0, 1) + camel.substring(1).replace(/[A-Z]/g, (c) => "_" + c)).toLowerCase();
}
function makeTypeName(proto2, parent, file) {
  let typeName;
  if (parent) {
    typeName = `${parent.typeName}.${proto2.name}`;
  } else if (file.proto.package.length > 0) {
    typeName = `${file.proto.package}.${proto2.name}`;
  } else {
    typeName = `${proto2.name}`;
  }
  return typeName;
}
function trimLeadingDot(typeName) {
  return typeName.startsWith(".") ? typeName.substring(1) : typeName;
}
function findOneof(proto2, allOneofs) {
  if (!unsafeIsSetExplicit(proto2, "oneofIndex")) {
    return void 0;
  }
  if (proto2.proto3Optional) {
    return void 0;
  }
  const oneof = allOneofs[proto2.oneofIndex];
  assert(oneof, `invalid FieldDescriptorProto: oneof #${proto2.oneofIndex} for field #${proto2.number} not found`);
  return oneof;
}
function getFieldPresence(proto2, oneof, isExtension, parent) {
  if (proto2.label == LABEL_REQUIRED) {
    return LEGACY_REQUIRED;
  }
  if (proto2.label == LABEL_REPEATED) {
    return IMPLICIT3;
  }
  if (!!oneof || proto2.proto3Optional) {
    return EXPLICIT;
  }
  if (isExtension) {
    return EXPLICIT;
  }
  const resolved = resolveFeature("fieldPresence", { proto: proto2, parent });
  if (resolved == IMPLICIT3 && (proto2.type == TYPE_MESSAGE || proto2.type == TYPE_GROUP)) {
    return EXPLICIT;
  }
  return resolved;
}
function isPackedField(proto2, parent) {
  if (proto2.label != LABEL_REPEATED) {
    return false;
  }
  switch (proto2.type) {
    case TYPE_STRING:
    case TYPE_BYTES:
    case TYPE_GROUP:
    case TYPE_MESSAGE:
      return false;
  }
  const o = proto2.options;
  if (o && unsafeIsSetExplicit(o, "packed")) {
    return o.packed;
  }
  return PACKED == resolveFeature("repeatedFieldEncoding", {
    proto: proto2,
    parent
  });
}
function findMapEntryFields(mapEntry) {
  const key = mapEntry.fields.find((f) => f.number === 1);
  const value = mapEntry.fields.find((f) => f.number === 2);
  assert(key && key.fieldKind == "scalar" && key.scalar != ScalarType.BYTES && key.scalar != ScalarType.FLOAT && key.scalar != ScalarType.DOUBLE && value && value.fieldKind != "list" && value.fieldKind != "map");
  return { key, value };
}
function isEnumOpen(desc) {
  var _a;
  return OPEN == resolveFeature("enumType", {
    proto: desc.proto,
    parent: (_a = desc.parent) !== null && _a !== void 0 ? _a : desc.file
  });
}
function isDelimitedEncoding(proto2, parent) {
  if (proto2.type == TYPE_GROUP) {
    return true;
  }
  return DELIMITED == resolveFeature("messageEncoding", {
    proto: proto2,
    parent
  });
}
function isUtf8Validated(proto2, parent) {
  return VERIFY == resolveFeature("utf8Validation", {
    proto: proto2,
    parent
  });
}
function resolveFeature(name, ref) {
  var _a, _b;
  const featureSet = (_a = ref.proto.options) === null || _a === void 0 ? void 0 : _a.features;
  if (featureSet) {
    const val = featureSet[name];
    if (val != 0) {
      return val;
    }
  }
  if ("kind" in ref) {
    if (ref.kind == "message") {
      return resolveFeature(name, (_b = ref.parent) !== null && _b !== void 0 ? _b : ref.file);
    }
    const editionDefaults = featureDefaults[ref.edition];
    if (!editionDefaults) {
      throw new Error(`feature default for edition ${ref.edition} not found`);
    }
    return editionDefaults[name];
  }
  return resolveFeature(name, ref.parent);
}
function assert(condition, msg) {
  if (!condition) {
    throw new Error(msg);
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/codegenv2/boot.js
function boot(boot2) {
  const root = bootFileDescriptorProto(boot2);
  root.messageType.forEach(restoreJsonNames);
  const reg = createEmbeddedFileRegistry(root, () => void 0);
  return reg.getFile(root.name);
}
function bootFileDescriptorProto(init) {
  const proto2 = /* @__PURE__ */ Object.create({
    syntax: "",
    edition: 0
  });
  return Object.assign(proto2, Object.assign(Object.assign({ $typeName: "google.protobuf.FileDescriptorProto", dependency: [], publicDependency: [], weakDependency: [], optionDependency: [], service: [], extension: [] }, init), { messageType: init.messageType.map(bootDescriptorProto), enumType: init.enumType.map(bootEnumDescriptorProto) }));
}
function bootDescriptorProto(init) {
  var _a, _b, _c, _d, _e, _f, _g, _h;
  const proto2 = /* @__PURE__ */ Object.create({
    visibility: 0
  });
  return Object.assign(proto2, {
    $typeName: "google.protobuf.DescriptorProto",
    name: init.name,
    field: (_b = (_a = init.field) === null || _a === void 0 ? void 0 : _a.map(bootFieldDescriptorProto)) !== null && _b !== void 0 ? _b : [],
    extension: [],
    nestedType: (_d = (_c = init.nestedType) === null || _c === void 0 ? void 0 : _c.map(bootDescriptorProto)) !== null && _d !== void 0 ? _d : [],
    enumType: (_f = (_e = init.enumType) === null || _e === void 0 ? void 0 : _e.map(bootEnumDescriptorProto)) !== null && _f !== void 0 ? _f : [],
    extensionRange: (_h = (_g = init.extensionRange) === null || _g === void 0 ? void 0 : _g.map((e) => Object.assign({ $typeName: "google.protobuf.DescriptorProto.ExtensionRange" }, e))) !== null && _h !== void 0 ? _h : [],
    oneofDecl: [],
    reservedRange: [],
    reservedName: []
  });
}
function bootFieldDescriptorProto(init) {
  const proto2 = /* @__PURE__ */ Object.create({
    label: 1,
    typeName: "",
    extendee: "",
    defaultValue: "",
    oneofIndex: 0,
    jsonName: "",
    proto3Optional: false
  });
  return Object.assign(proto2, Object.assign(Object.assign({ $typeName: "google.protobuf.FieldDescriptorProto" }, init), { options: init.options ? bootFieldOptions(init.options) : void 0 }));
}
function bootFieldOptions(init) {
  var _a, _b, _c;
  const proto2 = /* @__PURE__ */ Object.create({
    ctype: 0,
    packed: false,
    jstype: 0,
    lazy: false,
    unverifiedLazy: false,
    deprecated: false,
    weak: false,
    debugRedact: false,
    retention: 0
  });
  return Object.assign(proto2, Object.assign(Object.assign({ $typeName: "google.protobuf.FieldOptions" }, init), { targets: (_a = init.targets) !== null && _a !== void 0 ? _a : [], editionDefaults: (_c = (_b = init.editionDefaults) === null || _b === void 0 ? void 0 : _b.map((e) => Object.assign({ $typeName: "google.protobuf.FieldOptions.EditionDefault" }, e))) !== null && _c !== void 0 ? _c : [], uninterpretedOption: [] }));
}
function bootEnumDescriptorProto(init) {
  const proto2 = /* @__PURE__ */ Object.create({
    visibility: 0
  });
  return Object.assign(proto2, {
    $typeName: "google.protobuf.EnumDescriptorProto",
    name: init.name,
    reservedName: [],
    reservedRange: [],
    value: init.value.map((e) => Object.assign({ $typeName: "google.protobuf.EnumValueDescriptorProto" }, e))
  });
}

// node_modules/@bufbuild/protobuf/dist/esm/codegenv2/message.js
function messageDesc(file, path2, ...paths) {
  return paths.reduce((acc, cur) => acc.nestedMessages[cur], file.messages[path2]);
}

// node_modules/@bufbuild/protobuf/dist/esm/wkt/google/protobuf/descriptor_pb.js
var file_google_protobuf_descriptor = /* @__PURE__ */ boot({ "name": "google/protobuf/descriptor.proto", "package": "google.protobuf", "messageType": [{ "name": "FileDescriptorSet", "field": [{ "name": "file", "number": 1, "type": 11, "label": 3, "typeName": ".google.protobuf.FileDescriptorProto" }], "extensionRange": [{ "start": 536e6, "end": 536000001 }] }, { "name": "FileDescriptorProto", "field": [{ "name": "name", "number": 1, "type": 9, "label": 1 }, { "name": "package", "number": 2, "type": 9, "label": 1 }, { "name": "dependency", "number": 3, "type": 9, "label": 3 }, { "name": "public_dependency", "number": 10, "type": 5, "label": 3 }, { "name": "weak_dependency", "number": 11, "type": 5, "label": 3 }, { "name": "option_dependency", "number": 15, "type": 9, "label": 3 }, { "name": "message_type", "number": 4, "type": 11, "label": 3, "typeName": ".google.protobuf.DescriptorProto" }, { "name": "enum_type", "number": 5, "type": 11, "label": 3, "typeName": ".google.protobuf.EnumDescriptorProto" }, { "name": "service", "number": 6, "type": 11, "label": 3, "typeName": ".google.protobuf.ServiceDescriptorProto" }, { "name": "extension", "number": 7, "type": 11, "label": 3, "typeName": ".google.protobuf.FieldDescriptorProto" }, { "name": "options", "number": 8, "type": 11, "label": 1, "typeName": ".google.protobuf.FileOptions" }, { "name": "source_code_info", "number": 9, "type": 11, "label": 1, "typeName": ".google.protobuf.SourceCodeInfo" }, { "name": "syntax", "number": 12, "type": 9, "label": 1 }, { "name": "edition", "number": 14, "type": 14, "label": 1, "typeName": ".google.protobuf.Edition" }] }, { "name": "DescriptorProto", "field": [{ "name": "name", "number": 1, "type": 9, "label": 1 }, { "name": "field", "number": 2, "type": 11, "label": 3, "typeName": ".google.protobuf.FieldDescriptorProto" }, { "name": "extension", "number": 6, "type": 11, "label": 3, "typeName": ".google.protobuf.FieldDescriptorProto" }, { "name": "nested_type", "number": 3, "type": 11, "label": 3, "typeName": ".google.protobuf.DescriptorProto" }, { "name": "enum_type", "number": 4, "type": 11, "label": 3, "typeName": ".google.protobuf.EnumDescriptorProto" }, { "name": "extension_range", "number": 5, "type": 11, "label": 3, "typeName": ".google.protobuf.DescriptorProto.ExtensionRange" }, { "name": "oneof_decl", "number": 8, "type": 11, "label": 3, "typeName": ".google.protobuf.OneofDescriptorProto" }, { "name": "options", "number": 7, "type": 11, "label": 1, "typeName": ".google.protobuf.MessageOptions" }, { "name": "reserved_range", "number": 9, "type": 11, "label": 3, "typeName": ".google.protobuf.DescriptorProto.ReservedRange" }, { "name": "reserved_name", "number": 10, "type": 9, "label": 3 }, { "name": "visibility", "number": 11, "type": 14, "label": 1, "typeName": ".google.protobuf.SymbolVisibility" }], "nestedType": [{ "name": "ExtensionRange", "field": [{ "name": "start", "number": 1, "type": 5, "label": 1 }, { "name": "end", "number": 2, "type": 5, "label": 1 }, { "name": "options", "number": 3, "type": 11, "label": 1, "typeName": ".google.protobuf.ExtensionRangeOptions" }] }, { "name": "ReservedRange", "field": [{ "name": "start", "number": 1, "type": 5, "label": 1 }, { "name": "end", "number": 2, "type": 5, "label": 1 }] }] }, { "name": "ExtensionRangeOptions", "field": [{ "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }, { "name": "declaration", "number": 2, "type": 11, "label": 3, "typeName": ".google.protobuf.ExtensionRangeOptions.Declaration", "options": { "retention": 2 } }, { "name": "features", "number": 50, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "verification", "number": 3, "type": 14, "label": 1, "typeName": ".google.protobuf.ExtensionRangeOptions.VerificationState", "defaultValue": "UNVERIFIED", "options": { "retention": 2 } }], "nestedType": [{ "name": "Declaration", "field": [{ "name": "number", "number": 1, "type": 5, "label": 1 }, { "name": "full_name", "number": 2, "type": 9, "label": 1 }, { "name": "type", "number": 3, "type": 9, "label": 1 }, { "name": "reserved", "number": 5, "type": 8, "label": 1 }, { "name": "repeated", "number": 6, "type": 8, "label": 1 }] }], "enumType": [{ "name": "VerificationState", "value": [{ "name": "DECLARATION", "number": 0 }, { "name": "UNVERIFIED", "number": 1 }] }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "FieldDescriptorProto", "field": [{ "name": "name", "number": 1, "type": 9, "label": 1 }, { "name": "number", "number": 3, "type": 5, "label": 1 }, { "name": "label", "number": 4, "type": 14, "label": 1, "typeName": ".google.protobuf.FieldDescriptorProto.Label" }, { "name": "type", "number": 5, "type": 14, "label": 1, "typeName": ".google.protobuf.FieldDescriptorProto.Type" }, { "name": "type_name", "number": 6, "type": 9, "label": 1 }, { "name": "extendee", "number": 2, "type": 9, "label": 1 }, { "name": "default_value", "number": 7, "type": 9, "label": 1 }, { "name": "oneof_index", "number": 9, "type": 5, "label": 1 }, { "name": "json_name", "number": 10, "type": 9, "label": 1 }, { "name": "options", "number": 8, "type": 11, "label": 1, "typeName": ".google.protobuf.FieldOptions" }, { "name": "proto3_optional", "number": 17, "type": 8, "label": 1 }], "enumType": [{ "name": "Type", "value": [{ "name": "TYPE_DOUBLE", "number": 1 }, { "name": "TYPE_FLOAT", "number": 2 }, { "name": "TYPE_INT64", "number": 3 }, { "name": "TYPE_UINT64", "number": 4 }, { "name": "TYPE_INT32", "number": 5 }, { "name": "TYPE_FIXED64", "number": 6 }, { "name": "TYPE_FIXED32", "number": 7 }, { "name": "TYPE_BOOL", "number": 8 }, { "name": "TYPE_STRING", "number": 9 }, { "name": "TYPE_GROUP", "number": 10 }, { "name": "TYPE_MESSAGE", "number": 11 }, { "name": "TYPE_BYTES", "number": 12 }, { "name": "TYPE_UINT32", "number": 13 }, { "name": "TYPE_ENUM", "number": 14 }, { "name": "TYPE_SFIXED32", "number": 15 }, { "name": "TYPE_SFIXED64", "number": 16 }, { "name": "TYPE_SINT32", "number": 17 }, { "name": "TYPE_SINT64", "number": 18 }] }, { "name": "Label", "value": [{ "name": "LABEL_OPTIONAL", "number": 1 }, { "name": "LABEL_REPEATED", "number": 3 }, { "name": "LABEL_REQUIRED", "number": 2 }] }] }, { "name": "OneofDescriptorProto", "field": [{ "name": "name", "number": 1, "type": 9, "label": 1 }, { "name": "options", "number": 2, "type": 11, "label": 1, "typeName": ".google.protobuf.OneofOptions" }] }, { "name": "EnumDescriptorProto", "field": [{ "name": "name", "number": 1, "type": 9, "label": 1 }, { "name": "value", "number": 2, "type": 11, "label": 3, "typeName": ".google.protobuf.EnumValueDescriptorProto" }, { "name": "options", "number": 3, "type": 11, "label": 1, "typeName": ".google.protobuf.EnumOptions" }, { "name": "reserved_range", "number": 4, "type": 11, "label": 3, "typeName": ".google.protobuf.EnumDescriptorProto.EnumReservedRange" }, { "name": "reserved_name", "number": 5, "type": 9, "label": 3 }, { "name": "visibility", "number": 6, "type": 14, "label": 1, "typeName": ".google.protobuf.SymbolVisibility" }], "nestedType": [{ "name": "EnumReservedRange", "field": [{ "name": "start", "number": 1, "type": 5, "label": 1 }, { "name": "end", "number": 2, "type": 5, "label": 1 }] }] }, { "name": "EnumValueDescriptorProto", "field": [{ "name": "name", "number": 1, "type": 9, "label": 1 }, { "name": "number", "number": 2, "type": 5, "label": 1 }, { "name": "options", "number": 3, "type": 11, "label": 1, "typeName": ".google.protobuf.EnumValueOptions" }] }, { "name": "ServiceDescriptorProto", "field": [{ "name": "name", "number": 1, "type": 9, "label": 1 }, { "name": "method", "number": 2, "type": 11, "label": 3, "typeName": ".google.protobuf.MethodDescriptorProto" }, { "name": "options", "number": 3, "type": 11, "label": 1, "typeName": ".google.protobuf.ServiceOptions" }] }, { "name": "MethodDescriptorProto", "field": [{ "name": "name", "number": 1, "type": 9, "label": 1 }, { "name": "input_type", "number": 2, "type": 9, "label": 1 }, { "name": "output_type", "number": 3, "type": 9, "label": 1 }, { "name": "options", "number": 4, "type": 11, "label": 1, "typeName": ".google.protobuf.MethodOptions" }, { "name": "client_streaming", "number": 5, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "server_streaming", "number": 6, "type": 8, "label": 1, "defaultValue": "false" }] }, { "name": "FileOptions", "field": [{ "name": "java_package", "number": 1, "type": 9, "label": 1 }, { "name": "java_outer_classname", "number": 8, "type": 9, "label": 1 }, { "name": "java_multiple_files", "number": 10, "type": 8, "label": 1, "defaultValue": "false", "options": {} }, { "name": "java_generate_equals_and_hash", "number": 20, "type": 8, "label": 1, "options": { "deprecated": true } }, { "name": "java_string_check_utf8", "number": 27, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "optimize_for", "number": 9, "type": 14, "label": 1, "typeName": ".google.protobuf.FileOptions.OptimizeMode", "defaultValue": "SPEED" }, { "name": "go_package", "number": 11, "type": 9, "label": 1 }, { "name": "cc_generic_services", "number": 16, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "java_generic_services", "number": 17, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "py_generic_services", "number": 18, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "deprecated", "number": 23, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "cc_enable_arenas", "number": 31, "type": 8, "label": 1, "defaultValue": "true", "options": {} }, { "name": "objc_class_prefix", "number": 36, "type": 9, "label": 1 }, { "name": "csharp_namespace", "number": 37, "type": 9, "label": 1 }, { "name": "swift_prefix", "number": 39, "type": 9, "label": 1 }, { "name": "php_class_prefix", "number": 40, "type": 9, "label": 1 }, { "name": "php_namespace", "number": 41, "type": 9, "label": 1 }, { "name": "php_metadata_namespace", "number": 44, "type": 9, "label": 1 }, { "name": "ruby_package", "number": 45, "type": 9, "label": 1 }, { "name": "features", "number": 50, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }], "enumType": [{ "name": "OptimizeMode", "value": [{ "name": "SPEED", "number": 1 }, { "name": "CODE_SIZE", "number": 2 }, { "name": "LITE_RUNTIME", "number": 3 }] }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "MessageOptions", "field": [{ "name": "message_set_wire_format", "number": 1, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "no_standard_descriptor_accessor", "number": 2, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "deprecated", "number": 3, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "map_entry", "number": 7, "type": 8, "label": 1 }, { "name": "deprecated_legacy_json_field_conflicts", "number": 11, "type": 8, "label": 1, "options": { "deprecated": true } }, { "name": "features", "number": 12, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "FieldOptions", "field": [{ "name": "ctype", "number": 1, "type": 14, "label": 1, "typeName": ".google.protobuf.FieldOptions.CType", "defaultValue": "STRING" }, { "name": "packed", "number": 2, "type": 8, "label": 1 }, { "name": "jstype", "number": 6, "type": 14, "label": 1, "typeName": ".google.protobuf.FieldOptions.JSType", "defaultValue": "JS_NORMAL" }, { "name": "lazy", "number": 5, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "unverified_lazy", "number": 15, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "deprecated", "number": 3, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "weak", "number": 10, "type": 8, "label": 1, "defaultValue": "false", "options": { "deprecated": true } }, { "name": "debug_redact", "number": 16, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "retention", "number": 17, "type": 14, "label": 1, "typeName": ".google.protobuf.FieldOptions.OptionRetention" }, { "name": "targets", "number": 19, "type": 14, "label": 3, "typeName": ".google.protobuf.FieldOptions.OptionTargetType" }, { "name": "edition_defaults", "number": 20, "type": 11, "label": 3, "typeName": ".google.protobuf.FieldOptions.EditionDefault" }, { "name": "features", "number": 21, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "feature_support", "number": 22, "type": 11, "label": 1, "typeName": ".google.protobuf.FieldOptions.FeatureSupport" }, { "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }], "nestedType": [{ "name": "EditionDefault", "field": [{ "name": "edition", "number": 3, "type": 14, "label": 1, "typeName": ".google.protobuf.Edition" }, { "name": "value", "number": 2, "type": 9, "label": 1 }] }, { "name": "FeatureSupport", "field": [{ "name": "edition_introduced", "number": 1, "type": 14, "label": 1, "typeName": ".google.protobuf.Edition" }, { "name": "edition_deprecated", "number": 2, "type": 14, "label": 1, "typeName": ".google.protobuf.Edition" }, { "name": "deprecation_warning", "number": 3, "type": 9, "label": 1 }, { "name": "edition_removed", "number": 4, "type": 14, "label": 1, "typeName": ".google.protobuf.Edition" }, { "name": "removal_error", "number": 5, "type": 9, "label": 1 }] }], "enumType": [{ "name": "CType", "value": [{ "name": "STRING", "number": 0 }, { "name": "CORD", "number": 1 }, { "name": "STRING_PIECE", "number": 2 }] }, { "name": "JSType", "value": [{ "name": "JS_NORMAL", "number": 0 }, { "name": "JS_STRING", "number": 1 }, { "name": "JS_NUMBER", "number": 2 }] }, { "name": "OptionRetention", "value": [{ "name": "RETENTION_UNKNOWN", "number": 0 }, { "name": "RETENTION_RUNTIME", "number": 1 }, { "name": "RETENTION_SOURCE", "number": 2 }] }, { "name": "OptionTargetType", "value": [{ "name": "TARGET_TYPE_UNKNOWN", "number": 0 }, { "name": "TARGET_TYPE_FILE", "number": 1 }, { "name": "TARGET_TYPE_EXTENSION_RANGE", "number": 2 }, { "name": "TARGET_TYPE_MESSAGE", "number": 3 }, { "name": "TARGET_TYPE_FIELD", "number": 4 }, { "name": "TARGET_TYPE_ONEOF", "number": 5 }, { "name": "TARGET_TYPE_ENUM", "number": 6 }, { "name": "TARGET_TYPE_ENUM_ENTRY", "number": 7 }, { "name": "TARGET_TYPE_SERVICE", "number": 8 }, { "name": "TARGET_TYPE_METHOD", "number": 9 }] }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "OneofOptions", "field": [{ "name": "features", "number": 1, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "EnumOptions", "field": [{ "name": "allow_alias", "number": 2, "type": 8, "label": 1 }, { "name": "deprecated", "number": 3, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "deprecated_legacy_json_field_conflicts", "number": 6, "type": 8, "label": 1, "options": { "deprecated": true } }, { "name": "features", "number": 7, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "EnumValueOptions", "field": [{ "name": "deprecated", "number": 1, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "features", "number": 2, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "debug_redact", "number": 3, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "feature_support", "number": 4, "type": 11, "label": 1, "typeName": ".google.protobuf.FieldOptions.FeatureSupport" }, { "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "ServiceOptions", "field": [{ "name": "features", "number": 34, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "deprecated", "number": 33, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "MethodOptions", "field": [{ "name": "deprecated", "number": 33, "type": 8, "label": 1, "defaultValue": "false" }, { "name": "idempotency_level", "number": 34, "type": 14, "label": 1, "typeName": ".google.protobuf.MethodOptions.IdempotencyLevel", "defaultValue": "IDEMPOTENCY_UNKNOWN" }, { "name": "features", "number": 35, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "uninterpreted_option", "number": 999, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption" }], "enumType": [{ "name": "IdempotencyLevel", "value": [{ "name": "IDEMPOTENCY_UNKNOWN", "number": 0 }, { "name": "NO_SIDE_EFFECTS", "number": 1 }, { "name": "IDEMPOTENT", "number": 2 }] }], "extensionRange": [{ "start": 990, "end": 999 }, { "start": 1e3, "end": 536870912 }] }, { "name": "UninterpretedOption", "field": [{ "name": "name", "number": 2, "type": 11, "label": 3, "typeName": ".google.protobuf.UninterpretedOption.NamePart" }, { "name": "identifier_value", "number": 3, "type": 9, "label": 1 }, { "name": "positive_int_value", "number": 4, "type": 4, "label": 1 }, { "name": "negative_int_value", "number": 5, "type": 3, "label": 1 }, { "name": "double_value", "number": 6, "type": 1, "label": 1 }, { "name": "string_value", "number": 7, "type": 12, "label": 1 }, { "name": "aggregate_value", "number": 8, "type": 9, "label": 1 }], "nestedType": [{ "name": "NamePart", "field": [{ "name": "name_part", "number": 1, "type": 9, "label": 2 }, { "name": "is_extension", "number": 2, "type": 8, "label": 2 }] }] }, { "name": "FeatureSet", "field": [{ "name": "field_presence", "number": 1, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.FieldPresence", "options": { "retention": 1, "targets": [4, 1], "editionDefaults": [{ "value": "EXPLICIT", "edition": 900 }, { "value": "IMPLICIT", "edition": 999 }, { "value": "EXPLICIT", "edition": 1e3 }] } }, { "name": "enum_type", "number": 2, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.EnumType", "options": { "retention": 1, "targets": [6, 1], "editionDefaults": [{ "value": "CLOSED", "edition": 900 }, { "value": "OPEN", "edition": 999 }] } }, { "name": "repeated_field_encoding", "number": 3, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.RepeatedFieldEncoding", "options": { "retention": 1, "targets": [4, 1], "editionDefaults": [{ "value": "EXPANDED", "edition": 900 }, { "value": "PACKED", "edition": 999 }] } }, { "name": "utf8_validation", "number": 4, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.Utf8Validation", "options": { "retention": 1, "targets": [4, 1], "editionDefaults": [{ "value": "NONE", "edition": 900 }, { "value": "VERIFY", "edition": 999 }] } }, { "name": "message_encoding", "number": 5, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.MessageEncoding", "options": { "retention": 1, "targets": [4, 1], "editionDefaults": [{ "value": "LENGTH_PREFIXED", "edition": 900 }] } }, { "name": "json_format", "number": 6, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.JsonFormat", "options": { "retention": 1, "targets": [3, 6, 1], "editionDefaults": [{ "value": "LEGACY_BEST_EFFORT", "edition": 900 }, { "value": "ALLOW", "edition": 999 }] } }, { "name": "enforce_naming_style", "number": 7, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.EnforceNamingStyle", "options": { "retention": 2, "targets": [1, 2, 3, 4, 5, 6, 7, 8, 9], "editionDefaults": [{ "value": "STYLE_LEGACY", "edition": 900 }, { "value": "STYLE2024", "edition": 1001 }, { "value": "STYLE2026", "edition": 1002 }] } }, { "name": "default_symbol_visibility", "number": 8, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.VisibilityFeature.DefaultSymbolVisibility", "options": { "retention": 2, "targets": [1], "editionDefaults": [{ "value": "EXPORT_ALL", "edition": 900 }, { "value": "EXPORT_TOP_LEVEL", "edition": 1001 }, { "value": "STRICT", "edition": 1002 }] } }, { "name": "enforce_proto_limits", "number": 9, "type": 14, "label": 1, "typeName": ".google.protobuf.FeatureSet.ProtoLimitsFeature.EnforceProtoLimits", "options": { "retention": 2, "targets": [6, 3, 4, 5], "editionDefaults": [{ "value": "LEGACY_NO_EXPLICIT_LIMITS", "edition": 900 }, { "value": "PROTO_LIMITS2026", "edition": 1002 }] } }], "nestedType": [{ "name": "VisibilityFeature", "enumType": [{ "name": "DefaultSymbolVisibility", "value": [{ "name": "DEFAULT_SYMBOL_VISIBILITY_UNKNOWN", "number": 0 }, { "name": "EXPORT_ALL", "number": 1 }, { "name": "EXPORT_TOP_LEVEL", "number": 2 }, { "name": "LOCAL_ALL", "number": 3 }, { "name": "STRICT", "number": 4 }] }] }, { "name": "ProtoLimitsFeature", "enumType": [{ "name": "EnforceProtoLimits", "value": [{ "name": "PROTO_LIMITS_UNKNOWN", "number": 0 }, { "name": "LEGACY_NO_EXPLICIT_LIMITS", "number": 1 }, { "name": "PROTO_LIMITS2026", "number": 2 }] }] }], "enumType": [{ "name": "FieldPresence", "value": [{ "name": "FIELD_PRESENCE_UNKNOWN", "number": 0 }, { "name": "EXPLICIT", "number": 1 }, { "name": "IMPLICIT", "number": 2 }, { "name": "LEGACY_REQUIRED", "number": 3 }] }, { "name": "EnumType", "value": [{ "name": "ENUM_TYPE_UNKNOWN", "number": 0 }, { "name": "OPEN", "number": 1 }, { "name": "CLOSED", "number": 2 }] }, { "name": "RepeatedFieldEncoding", "value": [{ "name": "REPEATED_FIELD_ENCODING_UNKNOWN", "number": 0 }, { "name": "PACKED", "number": 1 }, { "name": "EXPANDED", "number": 2 }] }, { "name": "Utf8Validation", "value": [{ "name": "UTF8_VALIDATION_UNKNOWN", "number": 0 }, { "name": "VERIFY", "number": 2 }, { "name": "NONE", "number": 3 }] }, { "name": "MessageEncoding", "value": [{ "name": "MESSAGE_ENCODING_UNKNOWN", "number": 0 }, { "name": "LENGTH_PREFIXED", "number": 1 }, { "name": "DELIMITED", "number": 2 }] }, { "name": "JsonFormat", "value": [{ "name": "JSON_FORMAT_UNKNOWN", "number": 0 }, { "name": "ALLOW", "number": 1 }, { "name": "LEGACY_BEST_EFFORT", "number": 2 }] }, { "name": "EnforceNamingStyle", "value": [{ "name": "ENFORCE_NAMING_STYLE_UNKNOWN", "number": 0 }, { "name": "STYLE2024", "number": 1 }, { "name": "STYLE_LEGACY", "number": 2 }, { "name": "STYLE2026", "number": 3 }] }], "extensionRange": [{ "start": 1e3, "end": 9995 }, { "start": 9995, "end": 1e4 }, { "start": 1e4, "end": 10001 }] }, { "name": "FeatureSetDefaults", "field": [{ "name": "defaults", "number": 1, "type": 11, "label": 3, "typeName": ".google.protobuf.FeatureSetDefaults.FeatureSetEditionDefault" }, { "name": "minimum_edition", "number": 4, "type": 14, "label": 1, "typeName": ".google.protobuf.Edition" }, { "name": "maximum_edition", "number": 5, "type": 14, "label": 1, "typeName": ".google.protobuf.Edition" }], "nestedType": [{ "name": "FeatureSetEditionDefault", "field": [{ "name": "edition", "number": 3, "type": 14, "label": 1, "typeName": ".google.protobuf.Edition" }, { "name": "overridable_features", "number": 4, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }, { "name": "fixed_features", "number": 5, "type": 11, "label": 1, "typeName": ".google.protobuf.FeatureSet" }] }] }, { "name": "SourceCodeInfo", "field": [{ "name": "location", "number": 1, "type": 11, "label": 3, "typeName": ".google.protobuf.SourceCodeInfo.Location" }], "nestedType": [{ "name": "Location", "field": [{ "name": "path", "number": 1, "type": 5, "label": 3, "options": { "packed": true } }, { "name": "span", "number": 2, "type": 5, "label": 3, "options": { "packed": true } }, { "name": "leading_comments", "number": 3, "type": 9, "label": 1 }, { "name": "trailing_comments", "number": 4, "type": 9, "label": 1 }, { "name": "leading_detached_comments", "number": 6, "type": 9, "label": 3 }] }], "extensionRange": [{ "start": 536e6, "end": 536000001 }] }, { "name": "GeneratedCodeInfo", "field": [{ "name": "annotation", "number": 1, "type": 11, "label": 3, "typeName": ".google.protobuf.GeneratedCodeInfo.Annotation" }], "nestedType": [{ "name": "Annotation", "field": [{ "name": "path", "number": 1, "type": 5, "label": 3, "options": { "packed": true } }, { "name": "source_file", "number": 2, "type": 9, "label": 1 }, { "name": "begin", "number": 3, "type": 5, "label": 1 }, { "name": "end", "number": 4, "type": 5, "label": 1 }, { "name": "semantic", "number": 5, "type": 14, "label": 1, "typeName": ".google.protobuf.GeneratedCodeInfo.Annotation.Semantic" }], "enumType": [{ "name": "Semantic", "value": [{ "name": "NONE", "number": 0 }, { "name": "SET", "number": 1 }, { "name": "ALIAS", "number": 2 }] }] }] }], "enumType": [{ "name": "Edition", "value": [{ "name": "EDITION_UNKNOWN", "number": 0 }, { "name": "EDITION_LEGACY", "number": 900 }, { "name": "EDITION_PROTO2", "number": 998 }, { "name": "EDITION_PROTO3", "number": 999 }, { "name": "EDITION_2023", "number": 1e3 }, { "name": "EDITION_2024", "number": 1001 }, { "name": "EDITION_2026", "number": 1002 }, { "name": "EDITION_UNSTABLE", "number": 9999 }, { "name": "EDITION_1_TEST_ONLY", "number": 1 }, { "name": "EDITION_2_TEST_ONLY", "number": 2 }, { "name": "EDITION_99997_TEST_ONLY", "number": 99997 }, { "name": "EDITION_99998_TEST_ONLY", "number": 99998 }, { "name": "EDITION_99999_TEST_ONLY", "number": 99999 }, { "name": "EDITION_MAX", "number": 2147483647 }] }, { "name": "SymbolVisibility", "value": [{ "name": "VISIBILITY_UNSET", "number": 0 }, { "name": "VISIBILITY_LOCAL", "number": 1 }, { "name": "VISIBILITY_EXPORT", "number": 2 }] }] });
var FileDescriptorProtoSchema = /* @__PURE__ */ messageDesc(file_google_protobuf_descriptor, 1);
var ExtensionRangeOptions_VerificationState;
(function(ExtensionRangeOptions_VerificationState2) {
  ExtensionRangeOptions_VerificationState2[ExtensionRangeOptions_VerificationState2["DECLARATION"] = 0] = "DECLARATION";
  ExtensionRangeOptions_VerificationState2[ExtensionRangeOptions_VerificationState2["UNVERIFIED"] = 1] = "UNVERIFIED";
})(ExtensionRangeOptions_VerificationState || (ExtensionRangeOptions_VerificationState = {}));
var FieldDescriptorProto_Type;
(function(FieldDescriptorProto_Type2) {
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["DOUBLE"] = 1] = "DOUBLE";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["FLOAT"] = 2] = "FLOAT";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["INT64"] = 3] = "INT64";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["UINT64"] = 4] = "UINT64";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["INT32"] = 5] = "INT32";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["FIXED64"] = 6] = "FIXED64";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["FIXED32"] = 7] = "FIXED32";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["BOOL"] = 8] = "BOOL";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["STRING"] = 9] = "STRING";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["GROUP"] = 10] = "GROUP";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["MESSAGE"] = 11] = "MESSAGE";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["BYTES"] = 12] = "BYTES";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["UINT32"] = 13] = "UINT32";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["ENUM"] = 14] = "ENUM";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["SFIXED32"] = 15] = "SFIXED32";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["SFIXED64"] = 16] = "SFIXED64";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["SINT32"] = 17] = "SINT32";
  FieldDescriptorProto_Type2[FieldDescriptorProto_Type2["SINT64"] = 18] = "SINT64";
})(FieldDescriptorProto_Type || (FieldDescriptorProto_Type = {}));
var FieldDescriptorProto_Label;
(function(FieldDescriptorProto_Label2) {
  FieldDescriptorProto_Label2[FieldDescriptorProto_Label2["OPTIONAL"] = 1] = "OPTIONAL";
  FieldDescriptorProto_Label2[FieldDescriptorProto_Label2["REPEATED"] = 3] = "REPEATED";
  FieldDescriptorProto_Label2[FieldDescriptorProto_Label2["REQUIRED"] = 2] = "REQUIRED";
})(FieldDescriptorProto_Label || (FieldDescriptorProto_Label = {}));
var FileOptions_OptimizeMode;
(function(FileOptions_OptimizeMode2) {
  FileOptions_OptimizeMode2[FileOptions_OptimizeMode2["SPEED"] = 1] = "SPEED";
  FileOptions_OptimizeMode2[FileOptions_OptimizeMode2["CODE_SIZE"] = 2] = "CODE_SIZE";
  FileOptions_OptimizeMode2[FileOptions_OptimizeMode2["LITE_RUNTIME"] = 3] = "LITE_RUNTIME";
})(FileOptions_OptimizeMode || (FileOptions_OptimizeMode = {}));
var FieldOptions_CType;
(function(FieldOptions_CType2) {
  FieldOptions_CType2[FieldOptions_CType2["STRING"] = 0] = "STRING";
  FieldOptions_CType2[FieldOptions_CType2["CORD"] = 1] = "CORD";
  FieldOptions_CType2[FieldOptions_CType2["STRING_PIECE"] = 2] = "STRING_PIECE";
})(FieldOptions_CType || (FieldOptions_CType = {}));
var FieldOptions_JSType;
(function(FieldOptions_JSType2) {
  FieldOptions_JSType2[FieldOptions_JSType2["JS_NORMAL"] = 0] = "JS_NORMAL";
  FieldOptions_JSType2[FieldOptions_JSType2["JS_STRING"] = 1] = "JS_STRING";
  FieldOptions_JSType2[FieldOptions_JSType2["JS_NUMBER"] = 2] = "JS_NUMBER";
})(FieldOptions_JSType || (FieldOptions_JSType = {}));
var FieldOptions_OptionRetention;
(function(FieldOptions_OptionRetention2) {
  FieldOptions_OptionRetention2[FieldOptions_OptionRetention2["RETENTION_UNKNOWN"] = 0] = "RETENTION_UNKNOWN";
  FieldOptions_OptionRetention2[FieldOptions_OptionRetention2["RETENTION_RUNTIME"] = 1] = "RETENTION_RUNTIME";
  FieldOptions_OptionRetention2[FieldOptions_OptionRetention2["RETENTION_SOURCE"] = 2] = "RETENTION_SOURCE";
})(FieldOptions_OptionRetention || (FieldOptions_OptionRetention = {}));
var FieldOptions_OptionTargetType;
(function(FieldOptions_OptionTargetType2) {
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_UNKNOWN"] = 0] = "TARGET_TYPE_UNKNOWN";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_FILE"] = 1] = "TARGET_TYPE_FILE";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_EXTENSION_RANGE"] = 2] = "TARGET_TYPE_EXTENSION_RANGE";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_MESSAGE"] = 3] = "TARGET_TYPE_MESSAGE";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_FIELD"] = 4] = "TARGET_TYPE_FIELD";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_ONEOF"] = 5] = "TARGET_TYPE_ONEOF";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_ENUM"] = 6] = "TARGET_TYPE_ENUM";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_ENUM_ENTRY"] = 7] = "TARGET_TYPE_ENUM_ENTRY";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_SERVICE"] = 8] = "TARGET_TYPE_SERVICE";
  FieldOptions_OptionTargetType2[FieldOptions_OptionTargetType2["TARGET_TYPE_METHOD"] = 9] = "TARGET_TYPE_METHOD";
})(FieldOptions_OptionTargetType || (FieldOptions_OptionTargetType = {}));
var MethodOptions_IdempotencyLevel;
(function(MethodOptions_IdempotencyLevel2) {
  MethodOptions_IdempotencyLevel2[MethodOptions_IdempotencyLevel2["IDEMPOTENCY_UNKNOWN"] = 0] = "IDEMPOTENCY_UNKNOWN";
  MethodOptions_IdempotencyLevel2[MethodOptions_IdempotencyLevel2["NO_SIDE_EFFECTS"] = 1] = "NO_SIDE_EFFECTS";
  MethodOptions_IdempotencyLevel2[MethodOptions_IdempotencyLevel2["IDEMPOTENT"] = 2] = "IDEMPOTENT";
})(MethodOptions_IdempotencyLevel || (MethodOptions_IdempotencyLevel = {}));
var FeatureSet_VisibilityFeature_DefaultSymbolVisibility;
(function(FeatureSet_VisibilityFeature_DefaultSymbolVisibility2) {
  FeatureSet_VisibilityFeature_DefaultSymbolVisibility2[FeatureSet_VisibilityFeature_DefaultSymbolVisibility2["DEFAULT_SYMBOL_VISIBILITY_UNKNOWN"] = 0] = "DEFAULT_SYMBOL_VISIBILITY_UNKNOWN";
  FeatureSet_VisibilityFeature_DefaultSymbolVisibility2[FeatureSet_VisibilityFeature_DefaultSymbolVisibility2["EXPORT_ALL"] = 1] = "EXPORT_ALL";
  FeatureSet_VisibilityFeature_DefaultSymbolVisibility2[FeatureSet_VisibilityFeature_DefaultSymbolVisibility2["EXPORT_TOP_LEVEL"] = 2] = "EXPORT_TOP_LEVEL";
  FeatureSet_VisibilityFeature_DefaultSymbolVisibility2[FeatureSet_VisibilityFeature_DefaultSymbolVisibility2["LOCAL_ALL"] = 3] = "LOCAL_ALL";
  FeatureSet_VisibilityFeature_DefaultSymbolVisibility2[FeatureSet_VisibilityFeature_DefaultSymbolVisibility2["STRICT"] = 4] = "STRICT";
})(FeatureSet_VisibilityFeature_DefaultSymbolVisibility || (FeatureSet_VisibilityFeature_DefaultSymbolVisibility = {}));
var FeatureSet_ProtoLimitsFeature_EnforceProtoLimits;
(function(FeatureSet_ProtoLimitsFeature_EnforceProtoLimits2) {
  FeatureSet_ProtoLimitsFeature_EnforceProtoLimits2[FeatureSet_ProtoLimitsFeature_EnforceProtoLimits2["PROTO_LIMITS_UNKNOWN"] = 0] = "PROTO_LIMITS_UNKNOWN";
  FeatureSet_ProtoLimitsFeature_EnforceProtoLimits2[FeatureSet_ProtoLimitsFeature_EnforceProtoLimits2["LEGACY_NO_EXPLICIT_LIMITS"] = 1] = "LEGACY_NO_EXPLICIT_LIMITS";
  FeatureSet_ProtoLimitsFeature_EnforceProtoLimits2[FeatureSet_ProtoLimitsFeature_EnforceProtoLimits2["PROTO_LIMITS2026"] = 2] = "PROTO_LIMITS2026";
})(FeatureSet_ProtoLimitsFeature_EnforceProtoLimits || (FeatureSet_ProtoLimitsFeature_EnforceProtoLimits = {}));
var FeatureSet_FieldPresence;
(function(FeatureSet_FieldPresence2) {
  FeatureSet_FieldPresence2[FeatureSet_FieldPresence2["FIELD_PRESENCE_UNKNOWN"] = 0] = "FIELD_PRESENCE_UNKNOWN";
  FeatureSet_FieldPresence2[FeatureSet_FieldPresence2["EXPLICIT"] = 1] = "EXPLICIT";
  FeatureSet_FieldPresence2[FeatureSet_FieldPresence2["IMPLICIT"] = 2] = "IMPLICIT";
  FeatureSet_FieldPresence2[FeatureSet_FieldPresence2["LEGACY_REQUIRED"] = 3] = "LEGACY_REQUIRED";
})(FeatureSet_FieldPresence || (FeatureSet_FieldPresence = {}));
var FeatureSet_EnumType;
(function(FeatureSet_EnumType2) {
  FeatureSet_EnumType2[FeatureSet_EnumType2["ENUM_TYPE_UNKNOWN"] = 0] = "ENUM_TYPE_UNKNOWN";
  FeatureSet_EnumType2[FeatureSet_EnumType2["OPEN"] = 1] = "OPEN";
  FeatureSet_EnumType2[FeatureSet_EnumType2["CLOSED"] = 2] = "CLOSED";
})(FeatureSet_EnumType || (FeatureSet_EnumType = {}));
var FeatureSet_RepeatedFieldEncoding;
(function(FeatureSet_RepeatedFieldEncoding2) {
  FeatureSet_RepeatedFieldEncoding2[FeatureSet_RepeatedFieldEncoding2["REPEATED_FIELD_ENCODING_UNKNOWN"] = 0] = "REPEATED_FIELD_ENCODING_UNKNOWN";
  FeatureSet_RepeatedFieldEncoding2[FeatureSet_RepeatedFieldEncoding2["PACKED"] = 1] = "PACKED";
  FeatureSet_RepeatedFieldEncoding2[FeatureSet_RepeatedFieldEncoding2["EXPANDED"] = 2] = "EXPANDED";
})(FeatureSet_RepeatedFieldEncoding || (FeatureSet_RepeatedFieldEncoding = {}));
var FeatureSet_Utf8Validation;
(function(FeatureSet_Utf8Validation2) {
  FeatureSet_Utf8Validation2[FeatureSet_Utf8Validation2["UTF8_VALIDATION_UNKNOWN"] = 0] = "UTF8_VALIDATION_UNKNOWN";
  FeatureSet_Utf8Validation2[FeatureSet_Utf8Validation2["VERIFY"] = 2] = "VERIFY";
  FeatureSet_Utf8Validation2[FeatureSet_Utf8Validation2["NONE"] = 3] = "NONE";
})(FeatureSet_Utf8Validation || (FeatureSet_Utf8Validation = {}));
var FeatureSet_MessageEncoding;
(function(FeatureSet_MessageEncoding2) {
  FeatureSet_MessageEncoding2[FeatureSet_MessageEncoding2["MESSAGE_ENCODING_UNKNOWN"] = 0] = "MESSAGE_ENCODING_UNKNOWN";
  FeatureSet_MessageEncoding2[FeatureSet_MessageEncoding2["LENGTH_PREFIXED"] = 1] = "LENGTH_PREFIXED";
  FeatureSet_MessageEncoding2[FeatureSet_MessageEncoding2["DELIMITED"] = 2] = "DELIMITED";
})(FeatureSet_MessageEncoding || (FeatureSet_MessageEncoding = {}));
var FeatureSet_JsonFormat;
(function(FeatureSet_JsonFormat2) {
  FeatureSet_JsonFormat2[FeatureSet_JsonFormat2["JSON_FORMAT_UNKNOWN"] = 0] = "JSON_FORMAT_UNKNOWN";
  FeatureSet_JsonFormat2[FeatureSet_JsonFormat2["ALLOW"] = 1] = "ALLOW";
  FeatureSet_JsonFormat2[FeatureSet_JsonFormat2["LEGACY_BEST_EFFORT"] = 2] = "LEGACY_BEST_EFFORT";
})(FeatureSet_JsonFormat || (FeatureSet_JsonFormat = {}));
var FeatureSet_EnforceNamingStyle;
(function(FeatureSet_EnforceNamingStyle2) {
  FeatureSet_EnforceNamingStyle2[FeatureSet_EnforceNamingStyle2["ENFORCE_NAMING_STYLE_UNKNOWN"] = 0] = "ENFORCE_NAMING_STYLE_UNKNOWN";
  FeatureSet_EnforceNamingStyle2[FeatureSet_EnforceNamingStyle2["STYLE2024"] = 1] = "STYLE2024";
  FeatureSet_EnforceNamingStyle2[FeatureSet_EnforceNamingStyle2["STYLE_LEGACY"] = 2] = "STYLE_LEGACY";
  FeatureSet_EnforceNamingStyle2[FeatureSet_EnforceNamingStyle2["STYLE2026"] = 3] = "STYLE2026";
})(FeatureSet_EnforceNamingStyle || (FeatureSet_EnforceNamingStyle = {}));
var GeneratedCodeInfo_Annotation_Semantic;
(function(GeneratedCodeInfo_Annotation_Semantic2) {
  GeneratedCodeInfo_Annotation_Semantic2[GeneratedCodeInfo_Annotation_Semantic2["NONE"] = 0] = "NONE";
  GeneratedCodeInfo_Annotation_Semantic2[GeneratedCodeInfo_Annotation_Semantic2["SET"] = 1] = "SET";
  GeneratedCodeInfo_Annotation_Semantic2[GeneratedCodeInfo_Annotation_Semantic2["ALIAS"] = 2] = "ALIAS";
})(GeneratedCodeInfo_Annotation_Semantic || (GeneratedCodeInfo_Annotation_Semantic = {}));
var Edition;
(function(Edition2) {
  Edition2[Edition2["EDITION_UNKNOWN"] = 0] = "EDITION_UNKNOWN";
  Edition2[Edition2["EDITION_LEGACY"] = 900] = "EDITION_LEGACY";
  Edition2[Edition2["EDITION_PROTO2"] = 998] = "EDITION_PROTO2";
  Edition2[Edition2["EDITION_PROTO3"] = 999] = "EDITION_PROTO3";
  Edition2[Edition2["EDITION_2023"] = 1e3] = "EDITION_2023";
  Edition2[Edition2["EDITION_2024"] = 1001] = "EDITION_2024";
  Edition2[Edition2["EDITION_2026"] = 1002] = "EDITION_2026";
  Edition2[Edition2["EDITION_UNSTABLE"] = 9999] = "EDITION_UNSTABLE";
  Edition2[Edition2["EDITION_1_TEST_ONLY"] = 1] = "EDITION_1_TEST_ONLY";
  Edition2[Edition2["EDITION_2_TEST_ONLY"] = 2] = "EDITION_2_TEST_ONLY";
  Edition2[Edition2["EDITION_99997_TEST_ONLY"] = 99997] = "EDITION_99997_TEST_ONLY";
  Edition2[Edition2["EDITION_99998_TEST_ONLY"] = 99998] = "EDITION_99998_TEST_ONLY";
  Edition2[Edition2["EDITION_99999_TEST_ONLY"] = 99999] = "EDITION_99999_TEST_ONLY";
  Edition2[Edition2["EDITION_MAX"] = 2147483647] = "EDITION_MAX";
})(Edition || (Edition = {}));
var SymbolVisibility;
(function(SymbolVisibility2) {
  SymbolVisibility2[SymbolVisibility2["VISIBILITY_UNSET"] = 0] = "VISIBILITY_UNSET";
  SymbolVisibility2[SymbolVisibility2["VISIBILITY_LOCAL"] = 1] = "VISIBILITY_LOCAL";
  SymbolVisibility2[SymbolVisibility2["VISIBILITY_EXPORT"] = 2] = "VISIBILITY_EXPORT";
})(SymbolVisibility || (SymbolVisibility = {}));

// node_modules/@bufbuild/protobuf/dist/esm/from-binary.js
function makeReadContext(options) {
  return Object.assign(Object.assign({ readUnknownFields: true, recursionLimit: 100 }, options), { depth: 0 });
}
function fromBinary(schema, bytes, options) {
  const message = create(schema);
  compiledReader(schema).read(message, new BinaryReader(bytes), makeReadContext(options), bytes.byteLength);
  return message;
}
var compiledReaders = /* @__PURE__ */ new WeakMap();
function compiledReader(desc) {
  let compiled = compiledReaders.get(desc);
  if (compiled === void 0) {
    compiled = compileMessage(desc);
  }
  return compiled;
}
function compileMessage(desc) {
  const descString = String(desc);
  const fieldReaders = /* @__PURE__ */ new Map();
  const compiled = {
    read: compileMessageReader(descString, fieldReaders),
    readGroup: compileGroupReader(descString, fieldReaders)
  };
  compiledReaders.set(desc, compiled);
  for (const field of desc.fields) {
    fieldReaders.set(field.number, compileFieldReader(field));
  }
  return compiled;
}
function compileMessageReader(descString, fieldReaders) {
  return (message, reader, ctx, length) => {
    var _a;
    if (++ctx.depth > ctx.recursionLimit) {
      throw new Error(`cannot decode ${descString} from binary: maximum recursion depth of ${ctx.recursionLimit} reached`);
    }
    const end = reader.pos + length;
    const unknownFields = (_a = message.$unknown) !== null && _a !== void 0 ? _a : [];
    while (reader.pos < end) {
      const [fieldNo, wireType] = reader.tag();
      const fieldReader = fieldReaders.get(fieldNo);
      if (fieldReader === void 0) {
        const data = reader.skip(wireType, fieldNo, ctx.recursionLimit - ctx.depth);
        if (ctx.readUnknownFields) {
          unknownFields.push({ no: fieldNo, wireType, data });
        }
        continue;
      }
      fieldReader(message, reader, ctx, wireType);
    }
    if (unknownFields.length > 0) {
      message.$unknown = unknownFields;
    }
    ctx.depth--;
  };
}
function compileGroupReader(descString, fieldReaders) {
  return (message, reader, ctx, fieldNo) => {
    var _a;
    if (++ctx.depth > ctx.recursionLimit) {
      throw new Error(`cannot decode ${descString} from binary: maximum recursion depth of ${ctx.recursionLimit} reached`);
    }
    let recordFieldNo;
    let wireType;
    const unknownFields = (_a = message.$unknown) !== null && _a !== void 0 ? _a : [];
    while (reader.pos < reader.len) {
      [recordFieldNo, wireType] = reader.tag();
      if (wireType == WireType.EndGroup) {
        break;
      }
      const fieldReader = fieldReaders.get(recordFieldNo);
      if (fieldReader === void 0) {
        const data = reader.skip(wireType, recordFieldNo, ctx.recursionLimit - ctx.depth);
        if (ctx.readUnknownFields) {
          unknownFields.push({ no: recordFieldNo, wireType, data });
        }
        continue;
      }
      fieldReader(message, reader, ctx, wireType);
    }
    if (wireType != WireType.EndGroup || recordFieldNo !== fieldNo) {
      throw new Error("invalid end group tag");
    }
    if (unknownFields.length > 0) {
      message.$unknown = unknownFields;
    }
    ctx.depth--;
  };
}
function readField(message, reader, field, wireType, ctx) {
  compileFieldReader(field)(message[unsafeLocal], reader, ctx, wireType);
}
function compileFieldReader(field) {
  switch (field.fieldKind) {
    case "scalar":
      return compileScalarFieldReader(field);
    case "enum":
      return compileEnumFieldReader(field);
    case "message":
      return compileMessageFieldReader(field);
    case "list":
      return compileListFieldReader(field);
    case "map":
      return compileMapFieldReader(field);
  }
}
function compileScalarFieldReader(field) {
  const readScalar = compileScalarReader(field.scalar, field.utf8Validation, field.longAsString);
  const localName = field.localName;
  if (field.oneof) {
    const oneofLocalName = field.oneof.localName;
    return (message, reader) => {
      message[oneofLocalName] = {
        case: localName,
        value: readScalar(reader)
      };
    };
  }
  return (message, reader) => {
    message[localName] = readScalar(reader);
  };
}
function compileEnumFieldReader(field) {
  var _a;
  const localName = field.localName;
  const oneofLocalName = (_a = field.oneof) === null || _a === void 0 ? void 0 : _a.localName;
  if (field.enum.open) {
    if (oneofLocalName !== void 0) {
      return (message, reader) => {
        message[oneofLocalName] = { case: localName, value: reader.int32() };
      };
    }
    return (message, reader) => {
      message[localName] = reader.int32();
    };
  }
  const values = field.enum.values;
  const fieldNo = field.number;
  return (message, reader, ctx, wireType) => {
    var _a2;
    const val = reader.int32();
    if (values.some((v) => v.number === val)) {
      if (oneofLocalName !== void 0) {
        message[oneofLocalName] = { case: localName, value: val };
      } else {
        message[localName] = val;
      }
    } else if (ctx.readUnknownFields) {
      const bytes = [];
      varint32write(val, bytes);
      const unknownFields = (_a2 = message.$unknown) !== null && _a2 !== void 0 ? _a2 : [];
      unknownFields.push({
        no: fieldNo,
        wireType,
        data: new Uint8Array(bytes)
      });
      message.$unknown = unknownFields;
    }
  };
}
function compileMessageFieldReader(field) {
  const localName = field.localName;
  const { toMessage, toLocal } = localMessageMapper(field);
  const readChild = compileChildReader(field);
  if (field.oneof) {
    const oneofLocalName = field.oneof.localName;
    return (message, reader, ctx) => {
      const oneof = message[oneofLocalName];
      const child = toMessage(oneof.case === localName ? oneof.value : void 0);
      readChild(child, reader, ctx);
      message[oneofLocalName] = { case: localName, value: toLocal(child) };
    };
  }
  return (message, reader, ctx) => {
    const child = toMessage(message[localName]);
    readChild(child, reader, ctx);
    message[localName] = toLocal(child);
  };
}
function compileChildReader(field) {
  const compiledChild = compiledReader(field.message);
  if (field.delimitedEncoding) {
    const fieldNo = field.number;
    return (child, reader, ctx) => compiledChild.readGroup(child, reader, ctx, fieldNo);
  }
  return (child, reader, ctx) => compiledChild.read(child, reader, ctx, reader.uint32());
}
function compileListFieldReader(field) {
  const localName = field.localName;
  if (field.listKind == "message") {
    const { toMessage, toLocal } = localMessageMapper(field);
    const readChild = compileChildReader(field);
    return (message, reader, ctx) => {
      const child = toMessage(void 0);
      readChild(child, reader, ctx);
      message[localName].push(toLocal(child));
    };
  }
  const scalarType = field.listKind == "enum" ? ScalarType.INT32 : field.scalar;
  const longAsString = field.listKind == "scalar" ? field.longAsString : false;
  const readScalar = compileScalarReader(scalarType, field.utf8Validation, longAsString);
  const packedPossible = scalarType != ScalarType.STRING && scalarType != ScalarType.BYTES;
  return (message, reader, ctx, wireType) => {
    const items = message[localName];
    if (wireType == WireType.LengthDelimited && packedPossible) {
      const end = reader.uint32() + reader.pos;
      while (reader.pos < end) {
        items.push(readScalar(reader));
      }
    } else {
      items.push(readScalar(reader));
    }
  };
}
function compileMapFieldReader(field) {
  const localName = field.localName;
  const readKey = compileScalarReader(field.mapKey, field.utf8Validation, false);
  const keyZero = scalarZeroValue(field.mapKey, false);
  let readValue;
  let valueDefault;
  switch (field.mapKind) {
    case "scalar": {
      const scalar = field.scalar;
      const readScalar = compileScalarReader(scalar, field.utf8Validation, false);
      readValue = (reader) => readScalar(reader);
      if (scalar == ScalarType.BYTES) {
        valueDefault = () => new Uint8Array(0);
      } else {
        const zero = scalarZeroValue(scalar, false);
        valueDefault = () => zero;
      }
      break;
    }
    case "enum": {
      const zero = field.enum.values[0].number;
      readValue = (reader) => reader.int32();
      valueDefault = () => zero;
      break;
    }
    case "message": {
      const { toMessage, toLocal } = localMessageMapper(field);
      const readChild = compiledReader(field.message).read;
      readValue = (reader, ctx, existing) => {
        const child = toMessage(existing);
        readChild(child, reader, ctx, reader.uint32());
        return toLocal(child);
      };
      valueDefault = () => toLocal(toMessage(void 0));
      break;
    }
  }
  return (message, reader, ctx) => {
    const record = message[localName];
    let key;
    let val;
    const len = reader.uint32();
    const end = reader.pos + len;
    while (reader.pos < end) {
      const [fieldNo, wireType] = reader.tag();
      switch (fieldNo) {
        case 1:
          key = readKey(reader);
          break;
        case 2:
          val = readValue(reader, ctx, val);
          break;
        default:
          reader.skip(wireType, fieldNo, ctx.recursionLimit - ctx.depth);
      }
    }
    if (key === void 0) {
      key = keyZero;
    }
    if (val === void 0) {
      val = valueDefault();
    }
    setOwn(record, key, val);
  };
}
function compileScalarReader(type, utf8Validation, longAsString) {
  switch (type) {
    case ScalarType.STRING:
      return (reader) => reader.string(utf8Validation);
    case ScalarType.BOOL:
      return (reader) => reader.bool();
    case ScalarType.DOUBLE:
      return (reader) => reader.double();
    case ScalarType.FLOAT:
      return (reader) => reader.float();
    case ScalarType.INT32:
      return (reader) => reader.int32();
    case ScalarType.INT64:
      if (longAsString) {
        return (reader) => String(reader.int64());
      }
      return (reader) => reader.int64();
    case ScalarType.UINT64:
      if (longAsString) {
        return (reader) => String(reader.uint64());
      }
      return (reader) => reader.uint64();
    case ScalarType.FIXED64:
      if (longAsString) {
        return (reader) => String(reader.fixed64());
      }
      return (reader) => reader.fixed64();
    case ScalarType.BYTES:
      return (reader) => reader.bytes();
    case ScalarType.FIXED32:
      return (reader) => reader.fixed32();
    case ScalarType.SFIXED32:
      return (reader) => reader.sfixed32();
    case ScalarType.SFIXED64:
      if (longAsString) {
        return (reader) => String(reader.sfixed64());
      }
      return (reader) => reader.sfixed64();
    case ScalarType.SINT64:
      if (longAsString) {
        return (reader) => String(reader.sint64());
      }
      return (reader) => reader.sint64();
    case ScalarType.UINT32:
      return (reader) => reader.uint32();
    case ScalarType.SINT32:
      return (reader) => reader.sint32();
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/codegenv2/file.js
function fileDesc(b64, imports) {
  var _a;
  const root = fromBinary(FileDescriptorProtoSchema, base64Decode(b64));
  root.messageType.forEach(restoreJsonNames);
  root.dependency = (_a = imports === null || imports === void 0 ? void 0 : imports.map((f) => f.proto.name)) !== null && _a !== void 0 ? _a : [];
  const reg = createEmbeddedFileRegistry(root, (protoFileName) => imports === null || imports === void 0 ? void 0 : imports.find((f) => f.proto.name === protoFileName));
  return reg.getFile(root.name);
}

// node_modules/@bufbuild/protobuf/dist/esm/wkt/google/protobuf/timestamp_pb.js
var file_google_protobuf_timestamp = /* @__PURE__ */ fileDesc("Ch9nb29nbGUvcHJvdG9idWYvdGltZXN0YW1wLnByb3RvEg9nb29nbGUucHJvdG9idWYiKwoJVGltZXN0YW1wEg8KB3NlY29uZHMYASABKAMSDQoFbmFub3MYAiABKAVChQEKE2NvbS5nb29nbGUucHJvdG9idWZCDlRpbWVzdGFtcFByb3RvUAFaMmdvb2dsZS5nb2xhbmcub3JnL3Byb3RvYnVmL3R5cGVzL2tub3duL3RpbWVzdGFtcHBi+AEBogIDR1BCqgIeR29vZ2xlLlByb3RvYnVmLldlbGxLbm93blR5cGVzYgZwcm90bzM");

// node_modules/@bufbuild/protobuf/dist/esm/wkt/google/protobuf/any_pb.js
var file_google_protobuf_any = /* @__PURE__ */ fileDesc("Chlnb29nbGUvcHJvdG9idWYvYW55LnByb3RvEg9nb29nbGUucHJvdG9idWYiJgoDQW55EhAKCHR5cGVfdXJsGAEgASgJEg0KBXZhbHVlGAIgASgMQnYKE2NvbS5nb29nbGUucHJvdG9idWZCCEFueVByb3RvUAFaLGdvb2dsZS5nb2xhbmcub3JnL3Byb3RvYnVmL3R5cGVzL2tub3duL2FueXBiogIDR1BCqgIeR29vZ2xlLlByb3RvYnVmLldlbGxLbm93blR5cGVzYgZwcm90bzM");
var AnySchema = /* @__PURE__ */ messageDesc(file_google_protobuf_any, 0);

// node_modules/@bufbuild/protobuf/dist/esm/to-binary.js
var IMPLICIT4 = 2;
var LEGACY_REQUIRED2 = 3;
var writeDefaults = {
  writeUnknownFields: true
};
function makeWriteOptions(options) {
  return options ? Object.assign(Object.assign({}, writeDefaults), options) : writeDefaults;
}
function toBinary(schema, message, options) {
  const writer = new BinaryWriter();
  compiledWriter(schema)(writer, makeWriteOptions(options), message);
  return writer.finish();
}
var compiledWriters = /* @__PURE__ */ new WeakMap();
function compiledWriter(desc) {
  let compiled = compiledWriters.get(desc);
  if (compiled === void 0) {
    compiled = compileMessage2(desc);
  }
  return compiled;
}
function compileMessage2(desc) {
  const typeName = desc.typeName;
  const sortedFields = desc.fields.concat().sort((a, b) => a.number - b.number);
  const foreignField = sortedFields[0];
  const fieldWriters = [];
  const compiled = (writer, opts, message) => {
    if (message.$typeName !== typeName && foreignField !== void 0) {
      throw new FieldError(foreignField, `cannot use ${foreignField} with message ${message.$typeName}`, "ForeignFieldError");
    }
    for (let i = 0; i < fieldWriters.length; i++) {
      fieldWriters[i](writer, opts, message);
    }
    const unknown = message.$unknown;
    if (unknown !== void 0 && opts.writeUnknownFields) {
      for (let i = 0; i < unknown.length; i++) {
        const { no, wireType, data } = unknown[i];
        writer.tag(no, wireType).raw(data);
      }
    }
  };
  compiledWriters.set(desc, compiled);
  for (const field of sortedFields) {
    fieldWriters.push(compileField(field));
  }
  return compiled;
}
function compileField(field) {
  switch (field.fieldKind) {
    case "message":
    case "scalar":
    case "enum":
      return compileSingularField(field);
    case "list":
      return compileListField(field);
    case "map":
      return compileMapField(field);
  }
}
function compileSingularField(field) {
  const writeValue = compileSingularValue(field);
  const localName = field.localName;
  if (field.oneof) {
    const oneofLocalName = field.oneof.localName;
    return (writer, opts, message) => {
      const oneof = message[oneofLocalName];
      if (oneof.case === localName) {
        writeValue(writer, opts, oneof.value);
      }
    };
  }
  if (field.presence != IMPLICIT4) {
    const requiredError = field.presence == LEGACY_REQUIRED2 ? `cannot encode ${field} to binary: required field not set` : void 0;
    return (writer, opts, message) => {
      const value = message[localName];
      if (value !== void 0 && Object.prototype.hasOwnProperty.call(message, localName)) {
        writeValue(writer, opts, value);
      } else if (requiredError !== void 0) {
        throw new Error(requiredError);
      }
    };
  }
  if (field.fieldKind == "enum") {
    const zero = field.enum.values[0].number;
    return (writer, opts, message) => {
      const value = message[localName];
      if (value !== zero) {
        writeValue(writer, opts, value);
      }
    };
  }
  switch (field.scalar) {
    case ScalarType.BOOL:
      return (writer, opts, message) => {
        const value = message[localName];
        if (value !== false) {
          writeValue(writer, opts, value);
        }
      };
    case ScalarType.STRING:
      return (writer, opts, message) => {
        const value = message[localName];
        if (value !== "") {
          writeValue(writer, opts, value);
        }
      };
    case ScalarType.BYTES:
      return (writer, opts, message) => {
        const value = message[localName];
        if (!(value instanceof Uint8Array) || value.byteLength > 0) {
          writeValue(writer, opts, value);
        }
      };
    case ScalarType.DOUBLE:
    case ScalarType.FLOAT:
      return (writer, opts, message) => {
        const value = message[localName];
        if (!Object.is(value, 0)) {
          writeValue(writer, opts, value);
        }
      };
    default:
      return (writer, opts, message) => {
        const value = message[localName];
        if (value != 0) {
          writeValue(writer, opts, value);
        }
      };
  }
}
function compileSingularValue(field) {
  switch (field.fieldKind) {
    case "message": {
      const { toMessage } = localMessageMapper(field);
      const writeChild = compileChildWriter(field);
      return (writer, opts, value) => {
        writeChild(writer, opts, toMessage(value));
      };
    }
    case "scalar":
    case "enum": {
      const scalarType = field.fieldKind == "enum" ? ScalarType.INT32 : field.scalar;
      const fieldNo = field.number;
      const wireType = writeTypeOfScalar(scalarType);
      const writeScalar = compileScalarValue(scalarType, field.parent.typeName, field.name);
      return (writer, opts, value) => {
        writer.tag(fieldNo, wireType);
        writeScalar(writer, value);
      };
    }
  }
}
function compileListField(field) {
  const localName = field.localName;
  const fieldNo = field.number;
  switch (field.listKind) {
    case "message": {
      const { toMessage } = localMessageMapper(field);
      const writeChild = compileChildWriter(field);
      return (writer, opts, message) => {
        const items = message[localName];
        for (let i = 0; i < items.length; i++) {
          writeChild(writer, opts, toMessage(items[i]));
        }
      };
    }
    case "scalar":
    case "enum": {
      const scalarType = field.listKind == "enum" ? ScalarType.INT32 : field.scalar;
      const writeScalar = compileScalarValue(scalarType, field.parent.typeName, field.name);
      if (field.packed) {
        return (writer, opts, message) => {
          const items = message[localName];
          if (items.length == 0) {
            return;
          }
          writer.tag(fieldNo, WireType.LengthDelimited).fork();
          for (let i = 0; i < items.length; i++) {
            writeScalar(writer, items[i]);
          }
          writer.join();
        };
      }
      const wireType = writeTypeOfScalar(scalarType);
      return (writer, opts, message) => {
        const items = message[localName];
        for (let i = 0; i < items.length; i++) {
          writer.tag(fieldNo, wireType);
          writeScalar(writer, items[i]);
        }
      };
    }
  }
}
function compileMapField(field) {
  const localName = field.localName;
  const fieldNo = field.number;
  const writeKey = compileMapKey(field);
  if (field.mapKind == "message") {
    const { toMessage } = localMessageMapper(field);
    const writeMessage = compiledWriter(field.message);
    return (writer, opts, message) => {
      const record = message[localName];
      const keys = Object.keys(record);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        writer.tag(fieldNo, WireType.LengthDelimited).fork();
        writeKey(writer, key);
        writer.tag(2, WireType.LengthDelimited).fork();
        writeMessage(writer, opts, toMessage(record[key]));
        writer.join();
        writer.join();
      }
    };
  }
  const scalarType = field.mapKind == "enum" ? ScalarType.INT32 : field.scalar;
  const valueWireType = writeTypeOfScalar(scalarType);
  const writeScalar = compileScalarValue(scalarType, field.parent.typeName, field.name);
  return (writer, opts, message) => {
    const record = message[localName];
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      writer.tag(fieldNo, WireType.LengthDelimited).fork();
      writeKey(writer, key);
      writer.tag(2, valueWireType);
      writeScalar(writer, record[key]);
      writer.join();
    }
  };
}
function compileMapKey(field) {
  const wireType = writeTypeOfScalar(field.mapKey);
  const writeScalar = compileScalarValue(field.mapKey, field.parent.typeName, field.name);
  const convertKey = compileMapKeyConverter(field.mapKey);
  return (writer, key) => {
    writer.tag(1, wireType);
    writeScalar(writer, convertKey(key));
  };
}
function compileMapKeyConverter(type) {
  switch (type) {
    case ScalarType.STRING:
      return (key) => key;
    case ScalarType.BOOL:
      return (key) => key === "true" ? true : key === "false" ? false : key;
    case ScalarType.UINT64:
    case ScalarType.FIXED64:
      return (key) => {
        try {
          return protoInt64.uParse(key);
        } catch (_a) {
          return key;
        }
      };
    case ScalarType.INT64:
    case ScalarType.SFIXED64:
    case ScalarType.SINT64:
      return (key) => {
        try {
          return protoInt64.parse(key);
        } catch (_a) {
          return key;
        }
      };
    default:
      return (key) => {
        const n = Number.parseInt(key);
        return Number.isFinite(n) ? n : key;
      };
  }
}
function compileScalarValue(type, messageName, fieldName) {
  const writeScalar = compileScalarWrite(type);
  return (writer, value) => {
    try {
      writeScalar(writer, value);
    } catch (e) {
      if (e instanceof Error) {
        throw new Error(`cannot encode field ${messageName}.${fieldName} to binary: ${e.message}`);
      }
      throw e;
    }
  };
}
function compileScalarWrite(type) {
  switch (type) {
    case ScalarType.STRING:
      return (writer, value) => writer.string(value);
    case ScalarType.BOOL:
      return (writer, value) => writer.bool(value);
    case ScalarType.DOUBLE:
      return (writer, value) => writer.double(value);
    case ScalarType.FLOAT:
      return (writer, value) => writer.float(value);
    case ScalarType.INT32:
      return (writer, value) => writer.int32(value);
    case ScalarType.INT64:
      return (writer, value) => writer.int64(value);
    case ScalarType.UINT64:
      return (writer, value) => writer.uint64(value);
    case ScalarType.FIXED64:
      return (writer, value) => writer.fixed64(value);
    case ScalarType.BYTES:
      return (writer, value) => writer.bytes(value);
    case ScalarType.FIXED32:
      return (writer, value) => writer.fixed32(value);
    case ScalarType.SFIXED32:
      return (writer, value) => writer.sfixed32(value);
    case ScalarType.SFIXED64:
      return (writer, value) => writer.sfixed64(value);
    case ScalarType.SINT64:
      return (writer, value) => writer.sint64(value);
    case ScalarType.UINT32:
      return (writer, value) => writer.uint32(value);
    case ScalarType.SINT32:
      return (writer, value) => writer.sint32(value);
  }
}
function writeField(writer, opts, msg, field) {
  compileField(field)(writer, opts, msg[unsafeLocal]);
}
function compileChildWriter(field) {
  const fieldNo = field.number;
  const writeMessage = compiledWriter(field.message);
  if (field.delimitedEncoding) {
    return (writer, opts, child) => {
      writer.tag(fieldNo, WireType.StartGroup);
      writeMessage(writer, opts, child);
      writer.tag(fieldNo, WireType.EndGroup);
    };
  }
  return (writer, opts, child) => {
    writer.tag(fieldNo, WireType.LengthDelimited).fork();
    writeMessage(writer, opts, child);
    writer.join();
  };
}
function writeTypeOfScalar(type) {
  switch (type) {
    case ScalarType.BYTES:
    case ScalarType.STRING:
      return WireType.LengthDelimited;
    case ScalarType.DOUBLE:
    case ScalarType.FIXED64:
    case ScalarType.SFIXED64:
      return WireType.Bit64;
    case ScalarType.FIXED32:
    case ScalarType.SFIXED32:
    case ScalarType.FLOAT:
      return WireType.Bit32;
    default:
      return WireType.Varint;
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/wkt/any.js
function anyPack(schema, message, into) {
  let ret = false;
  if (!into) {
    into = create(AnySchema);
    ret = true;
  }
  into.value = toBinary(schema, message);
  into.typeUrl = typeNameToUrl(message.$typeName);
  return ret ? into : void 0;
}
function anyIs(any, descOrTypeName) {
  if (any.typeUrl === "") {
    return false;
  }
  const want = typeof descOrTypeName == "string" ? descOrTypeName : descOrTypeName.typeName;
  const got = typeUrlToName(any.typeUrl);
  return want === got;
}
function anyUnpack(any, registryOrMessageDesc) {
  if (any.typeUrl === "") {
    return void 0;
  }
  const desc = registryOrMessageDesc.kind == "message" ? registryOrMessageDesc : registryOrMessageDesc.getMessage(typeUrlToName(any.typeUrl));
  if (!desc || !anyIs(any, desc)) {
    return void 0;
  }
  return fromBinary(desc, any.value);
}
function typeNameToUrl(name) {
  return `type.googleapis.com/${name}`;
}
function typeUrlToName(url2) {
  const slash = url2.lastIndexOf("/");
  const name = slash >= 0 ? url2.substring(slash + 1) : url2;
  if (!name.length) {
    throw new Error(`invalid type url: ${url2}`);
  }
  return name;
}

// node_modules/@bufbuild/protobuf/dist/esm/wkt/google/protobuf/struct_pb.js
var file_google_protobuf_struct = /* @__PURE__ */ fileDesc("Chxnb29nbGUvcHJvdG9idWYvc3RydWN0LnByb3RvEg9nb29nbGUucHJvdG9idWYihAEKBlN0cnVjdBIzCgZmaWVsZHMYASADKAsyIy5nb29nbGUucHJvdG9idWYuU3RydWN0LkZpZWxkc0VudHJ5GkUKC0ZpZWxkc0VudHJ5EgsKA2tleRgBIAEoCRIlCgV2YWx1ZRgCIAEoCzIWLmdvb2dsZS5wcm90b2J1Zi5WYWx1ZToCOAEi6gEKBVZhbHVlEjAKCm51bGxfdmFsdWUYASABKA4yGi5nb29nbGUucHJvdG9idWYuTnVsbFZhbHVlSAASFgoMbnVtYmVyX3ZhbHVlGAIgASgBSAASFgoMc3RyaW5nX3ZhbHVlGAMgASgJSAASFAoKYm9vbF92YWx1ZRgEIAEoCEgAEi8KDHN0cnVjdF92YWx1ZRgFIAEoCzIXLmdvb2dsZS5wcm90b2J1Zi5TdHJ1Y3RIABIwCgpsaXN0X3ZhbHVlGAYgASgLMhouZ29vZ2xlLnByb3RvYnVmLkxpc3RWYWx1ZUgAQgYKBGtpbmQiMwoJTGlzdFZhbHVlEiYKBnZhbHVlcxgBIAMoCzIWLmdvb2dsZS5wcm90b2J1Zi5WYWx1ZSobCglOdWxsVmFsdWUSDgoKTlVMTF9WQUxVRRAAQn8KE2NvbS5nb29nbGUucHJvdG9idWZCC1N0cnVjdFByb3RvUAFaL2dvb2dsZS5nb2xhbmcub3JnL3Byb3RvYnVmL3R5cGVzL2tub3duL3N0cnVjdHBi+AEBogIDR1BCqgIeR29vZ2xlLlByb3RvYnVmLldlbGxLbm93blR5cGVzYgZwcm90bzM");
var StructSchema = /* @__PURE__ */ messageDesc(file_google_protobuf_struct, 0);
var ValueSchema = /* @__PURE__ */ messageDesc(file_google_protobuf_struct, 1);
var ListValueSchema = /* @__PURE__ */ messageDesc(file_google_protobuf_struct, 2);
var NullValue;
(function(NullValue2) {
  NullValue2[NullValue2["NULL_VALUE"] = 0] = "NULL_VALUE";
})(NullValue || (NullValue = {}));

// node_modules/@bufbuild/protobuf/dist/esm/extensions.js
function getExtension(message, extension, options) {
  assertExtendee(extension, message);
  const ufs = filterUnknownFields(message.$unknown, extension);
  const [container, field, get] = createExtensionContainer(extension);
  const ctx = makeReadContext(options);
  for (const uf of ufs) {
    readField(container, new BinaryReader(uf.data), field, uf.wireType, ctx);
  }
  return get();
}
function setExtension(message, extension, value) {
  var _a;
  assertExtendee(extension, message);
  const ufs = ((_a = message.$unknown) !== null && _a !== void 0 ? _a : []).filter((uf) => uf.no !== extension.number);
  const [container, field] = createExtensionContainer(extension, value);
  const writer = new BinaryWriter();
  writeField(writer, { writeUnknownFields: true }, container, field);
  const reader = new BinaryReader(writer.finish());
  while (reader.pos < reader.len) {
    const [no, wireType] = reader.tag();
    const data = reader.skip(wireType, no);
    ufs.push({ no, wireType, data });
  }
  message.$unknown = ufs;
}
function filterUnknownFields(unknownFields, extension) {
  if (unknownFields === void 0)
    return [];
  if (extension.fieldKind === "enum" || extension.fieldKind === "scalar") {
    for (let i = unknownFields.length - 1; i >= 0; --i) {
      if (unknownFields[i].no == extension.number) {
        return [unknownFields[i]];
      }
    }
    return [];
  }
  return unknownFields.filter((uf) => uf.no === extension.number);
}
function createExtensionContainer(extension, value) {
  const localName = extension.typeName;
  const field = Object.assign(Object.assign({}, extension), { kind: "field", parent: extension.extendee, localName });
  const desc = Object.assign(Object.assign({}, extension.extendee), { fields: [field], members: [field], oneofs: [] });
  const container = create(desc, value !== void 0 ? { [localName]: value } : void 0);
  return [
    reflect(desc, container),
    field,
    () => {
      const value2 = container[localName];
      if (value2 === void 0) {
        const desc2 = extension.message;
        if (isWrapperDesc(desc2)) {
          return scalarZeroValue(desc2.fields[0].scalar, desc2.fields[0].longAsString);
        }
        return create(desc2);
      }
      return value2;
    }
  ];
}
function assertExtendee(extension, message) {
  if (extension.extendee.typeName != message.$typeName) {
    throw new Error(`extension ${extension.typeName} can only be applied to message ${extension.extendee.typeName}`);
  }
}

// node_modules/@bufbuild/protobuf/dist/esm/wkt/json.js
var timestampMsMin = /* @__PURE__ */ Date.parse("0001-01-01T00:00:00Z");
var timestampMsMax = /* @__PURE__ */ Date.parse("9999-12-31T23:59:59Z");
var durationSecondsMin = -315576e6;
var durationSecondsMax = 315576e6;

// node_modules/@bufbuild/protobuf/dist/esm/to-json.js
var LEGACY_REQUIRED3 = 3;
var IMPLICIT5 = 2;
var jsonWriteDefaults = {
  alwaysEmitImplicit: false,
  enumAsInteger: false,
  useProtoFieldName: false
};
function makeWriteOptions2(options) {
  return options ? Object.assign(Object.assign({}, jsonWriteDefaults), options) : jsonWriteDefaults;
}
function toJson(schema, message, options) {
  return compiledWriter2(schema)(makeWriteOptions2(options), message);
}
function toJsonString(schema, message, options) {
  var _a;
  const jsonValue = toJson(schema, message, options);
  return JSON.stringify(jsonValue, null, (_a = options === null || options === void 0 ? void 0 : options.prettySpaces) !== null && _a !== void 0 ? _a : 0);
}
var compiledWriters2 = /* @__PURE__ */ new WeakMap();
function compiledWriter2(desc) {
  let compiled = compiledWriters2.get(desc);
  if (compiled === void 0) {
    compiled = compileMessage3(desc);
  }
  return compiled;
}
function compileMessage3(desc) {
  const typeName = desc.typeName;
  const writeWkt = compileWkt(desc);
  if (writeWkt !== void 0) {
    const foreignField2 = desc.fields[0];
    const compiledWriter4 = (opts, message) => {
      if (message.$typeName !== typeName && foreignField2 !== void 0) {
        throw new FieldError(foreignField2, `cannot use ${foreignField2} with message ${message.$typeName}`, "ForeignFieldError");
      }
      return writeWkt(opts, message);
    };
    compiledWriters2.set(desc, compiledWriter4);
    return compiledWriter4;
  }
  const sortedFields = desc.fields.concat().sort((a, b) => a.number - b.number);
  const foreignField = sortedFields[0];
  const fieldWriters = [];
  const compiledWriter3 = (opts, message) => {
    if (message.$typeName !== typeName && foreignField !== void 0) {
      throw new FieldError(foreignField, `cannot use ${foreignField} with message ${message.$typeName}`, "ForeignFieldError");
    }
    const json2 = {};
    for (let i = 0; i < fieldWriters.length; i++) {
      fieldWriters[i](opts, message, json2);
    }
    if (opts.registry) {
      writeExtensions(json2, opts, opts.registry, message, desc);
    }
    return json2;
  };
  compiledWriters2.set(desc, compiledWriter3);
  for (const field of sortedFields) {
    const writeField2 = compileField2(field);
    fieldWriters.push(field.jsonName === "__proto__" || field.name === "__proto__" ? writeOwnKeys(writeField2) : writeField2);
  }
  return compiledWriter3;
}
function writeOwnKeys(writeField2) {
  return (opts, message, json2) => {
    const tmp = /* @__PURE__ */ Object.create(null);
    writeField2(opts, message, tmp);
    for (const key of Object.keys(tmp)) {
      setOwn(json2, key, tmp[key]);
    }
  };
}
function compileWkt(desc) {
  if (!desc.typeName.startsWith("google.protobuf.")) {
    return void 0;
  }
  switch (desc.typeName) {
    case "google.protobuf.Any":
      return (opts, message) => anyToJson(message, opts);
    case "google.protobuf.Timestamp":
      return (opts, message) => timestampToJson(message);
    case "google.protobuf.Duration":
      return (opts, message) => durationToJson(message);
    case "google.protobuf.FieldMask":
      return (opts, message) => fieldMaskToJson(message);
    case "google.protobuf.Struct":
      return (opts, message) => structToJson(message);
    case "google.protobuf.Value":
      return (opts, message) => valueToJson(message);
    case "google.protobuf.ListValue":
      return (opts, message) => listValueToJson(message);
    default:
      if (isWrapperDesc(desc)) {
        const valueField = desc.fields[0];
        const localName = valueField.localName;
        const zero = scalarZeroValue(valueField.scalar, false);
        const writeScalar = compileScalarValue2(valueField);
        return (opts, message) => {
          const value = message[localName];
          return writeScalar(opts, value === void 0 ? zero : value);
        };
      }
      return void 0;
  }
}
function compileField2(field) {
  switch (field.fieldKind) {
    case "scalar":
    case "enum":
    case "message":
      return compileSingularField2(field);
    case "list":
    case "map": {
      const writeValue = field.fieldKind == "list" ? compileListValue(field) : compileMapValue(field);
      const protoName = field.name;
      const jsonKey = field.jsonName;
      const localName = field.localName;
      return (opts, message, json2) => {
        const value = writeValue(opts, message[localName]);
        if (value !== void 0) {
          json2[opts.useProtoFieldName ? protoName : jsonKey] = value;
        }
      };
    }
  }
}
function compileSingularField2(field) {
  const writeValue = compileSingularValue2(field);
  const protoName = field.name;
  const jsonKey = field.jsonName;
  const localName = field.localName;
  if (field.oneof) {
    const oneofLocalName = field.oneof.localName;
    return (opts, message, json2) => {
      const oneof = message[oneofLocalName];
      if (oneof.case === localName) {
        json2[opts.useProtoFieldName ? protoName : jsonKey] = writeValue(opts, oneof.value);
      }
    };
  }
  if (field.presence != IMPLICIT5) {
    const requiredError = field.presence == LEGACY_REQUIRED3 ? `cannot encode ${field} to JSON: required field not set` : void 0;
    return (opts, message, json2) => {
      const value = message[localName];
      if (value !== void 0 && Object.prototype.hasOwnProperty.call(message, localName)) {
        json2[opts.useProtoFieldName ? protoName : jsonKey] = writeValue(opts, value);
      } else if (requiredError !== void 0) {
        throw new Error(requiredError);
      }
    };
  }
  if (field.fieldKind == "enum") {
    const zero = field.enum.values[0].number;
    return (opts, message, json2) => {
      const value = message[localName];
      if (value !== zero || opts.alwaysEmitImplicit) {
        json2[opts.useProtoFieldName ? protoName : jsonKey] = writeValue(opts, value);
      }
    };
  }
  switch (field.scalar) {
    case ScalarType.BOOL:
      return (opts, message, json2) => {
        const value = message[localName];
        if (value !== false || opts.alwaysEmitImplicit) {
          json2[opts.useProtoFieldName ? protoName : jsonKey] = writeValue(opts, value);
        }
      };
    case ScalarType.STRING:
      return (opts, message, json2) => {
        const value = message[localName];
        if (value !== "" || opts.alwaysEmitImplicit) {
          json2[opts.useProtoFieldName ? protoName : jsonKey] = writeValue(opts, value);
        }
      };
    case ScalarType.BYTES:
      return (opts, message, json2) => {
        const value = message[localName];
        if (!(value instanceof Uint8Array) || value.byteLength > 0 || opts.alwaysEmitImplicit) {
          json2[opts.useProtoFieldName ? protoName : jsonKey] = writeValue(opts, value);
        }
      };
    case ScalarType.DOUBLE:
    case ScalarType.FLOAT:
      return (opts, message, json2) => {
        const value = message[localName];
        if (!Object.is(value, 0) || opts.alwaysEmitImplicit) {
          json2[opts.useProtoFieldName ? protoName : jsonKey] = writeValue(opts, value);
        }
      };
    default:
      return (opts, message, json2) => {
        const value = message[localName];
        if (value != 0 || opts.alwaysEmitImplicit) {
          json2[opts.useProtoFieldName ? protoName : jsonKey] = writeValue(opts, value);
        }
      };
  }
}
function compileFieldValue(field) {
  switch (field.fieldKind) {
    case "scalar":
    case "enum":
    case "message":
      return compileSingularValue2(field);
    case "list":
      return compileListValue(field);
    case "map":
      return compileMapValue(field);
  }
}
function compileSingularValue2(field) {
  switch (field.fieldKind) {
    case "scalar":
      return compileScalarValue2(field);
    case "enum":
      return compileEnumValue(field);
    case "message":
      return compileMessageValue(field);
  }
}
function compileMessageValue(field) {
  const { toMessage } = localMessageMapper(field);
  const writeMessage = compiledWriter2(field.message);
  return (opts, value) => writeMessage(opts, toMessage(value));
}
function compileListValue(field) {
  const writeItem = compileListItemValue(field);
  return (opts, value) => {
    const items = value;
    if (items.length == 0 && !opts.alwaysEmitImplicit) {
      return void 0;
    }
    const jsonArray = [];
    for (let i = 0; i < items.length; i++) {
      jsonArray.push(writeItem(opts, items[i]));
    }
    return jsonArray;
  };
}
function compileListItemValue(field) {
  switch (field.listKind) {
    case "scalar":
      return compileScalarValue2(field);
    case "enum":
      return compileEnumValue(field);
    case "message":
      return compileMessageValue(field);
  }
}
function compileMapValue(field) {
  const writeMapValue = compileMapEntryValue(field);
  return (opts, value) => {
    const record = value;
    const keys = Object.keys(record);
    if (keys.length == 0 && !opts.alwaysEmitImplicit) {
      return void 0;
    }
    const jsonObject = {};
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      setOwn(jsonObject, key, writeMapValue(opts, record[key]));
    }
    return jsonObject;
  };
}
function compileMapEntryValue(field) {
  switch (field.mapKind) {
    case "scalar":
      return compileScalarValue2(field);
    case "enum":
      return compileEnumValue(field);
    case "message":
      return compileMessageValue(field);
  }
}
function compileEnumValue(field) {
  const desc = field.enum;
  if (desc.typeName == "google.protobuf.NullValue") {
    return (opts, value) => {
      if (typeof value != "number") {
        throw errorEnumValue(desc, value);
      }
      return null;
    };
  }
  return (opts, value) => {
    var _a, _b;
    if (typeof value != "number") {
      throw errorEnumValue(desc, value);
    }
    if (opts.enumAsInteger) {
      return value;
    }
    return (_b = (_a = desc.value[value]) === null || _a === void 0 ? void 0 : _a.jsonName) !== null && _b !== void 0 ? _b : value;
  };
}
function errorEnumValue(desc, value) {
  return new Error(`cannot encode ${desc} to JSON: expected number, got ${formatVal(value)}`);
}
function compileScalarValue2(field) {
  switch (field.scalar) {
    // int32, fixed32, uint32: JSON value will be a decimal number. Either numbers or strings are accepted.
    case ScalarType.INT32:
    case ScalarType.SFIXED32:
    case ScalarType.SINT32:
    case ScalarType.FIXED32:
    case ScalarType.UINT32:
      return (opts, value) => {
        if (typeof value != "number") {
          throw errorScalarValue(field, value);
        }
        return value;
      };
    // float, double: JSON value will be a number or one of the special string values "NaN", "Infinity", and "-Infinity".
    // Either numbers or strings are accepted. Exponent notation is also accepted.
    case ScalarType.FLOAT:
    case ScalarType.DOUBLE:
      return (opts, value) => {
        if (typeof value != "number") {
          throw errorScalarValue(field, value);
        }
        if (Number.isNaN(value))
          return "NaN";
        if (value === Number.POSITIVE_INFINITY)
          return "Infinity";
        if (value === Number.NEGATIVE_INFINITY)
          return "-Infinity";
        return value;
      };
    // string:
    case ScalarType.STRING:
      return (opts, value) => {
        if (typeof value != "string") {
          throw errorScalarValue(field, value);
        }
        return value;
      };
    // bool:
    case ScalarType.BOOL:
      return (opts, value) => {
        if (typeof value != "boolean") {
          throw errorScalarValue(field, value);
        }
        return value;
      };
    // JSON value will be a decimal string. Either numbers or strings are accepted.
    case ScalarType.UINT64:
    case ScalarType.FIXED64:
    case ScalarType.INT64:
    case ScalarType.SFIXED64:
    case ScalarType.SINT64:
      return (opts, value) => {
        if (typeof value == "bigint" || typeof value == "string" || typeof value == "number" && Number.isInteger(value)) {
          return value.toString();
        }
        throw errorScalarValue(field, value);
      };
    // bytes: JSON value will be the data encoded as a string using standard base64 encoding with paddings.
    // Either standard or URL-safe base64 encoding with/without paddings are accepted.
    case ScalarType.BYTES:
      return (opts, value) => {
        if (value instanceof Uint8Array) {
          return base64Encode(value);
        }
        throw errorScalarValue(field, value);
      };
  }
}
function errorScalarValue(field, value) {
  var _a;
  return new Error(`cannot encode ${field} to JSON: ${(_a = checkField(field, value)) === null || _a === void 0 ? void 0 : _a.message}`);
}
function writeExtensions(json2, opts, registry, message, desc) {
  const unknown = message.$unknown;
  if (unknown === void 0) {
    return;
  }
  const tagSeen = /* @__PURE__ */ new Set();
  for (let i = 0; i < unknown.length; i++) {
    const { no } = unknown[i];
    if (!tagSeen.has(no)) {
      tagSeen.add(no);
      const extension = registry.getExtensionFor(desc, no);
      if (!extension) {
        continue;
      }
      const value = getExtension(message, extension);
      const [container, field] = createExtensionContainer(extension, value);
      const local = container[unsafeLocal];
      const jsonValue = compileFieldValue(field)(opts, local[field.localName]);
      if (jsonValue !== void 0) {
        json2[extension.jsonName] = jsonValue;
      }
    }
  }
}
function anyToJson(val, opts) {
  if (val.typeUrl === "") {
    return {};
  }
  const { registry } = opts;
  let message;
  let desc;
  if (registry) {
    message = anyUnpack(val, registry);
    if (message) {
      desc = registry.getMessage(message.$typeName);
    }
  }
  if (!desc || !message) {
    throw new Error(`cannot encode message ${val.$typeName} to JSON: "${val.typeUrl}" is not in the type registry`);
  }
  const json2 = hasCustomJsonRepresentation(desc) ? {
    value: compiledWriter2(desc)(opts, message)
  } : compiledWriter2(desc)(opts, message);
  json2["@type"] = val.typeUrl;
  return json2;
}
function durationToJson(val) {
  const seconds = Number(val.seconds);
  const nanos = val.nanos;
  if (seconds > durationSecondsMax || seconds < durationSecondsMin) {
    throw new Error(`cannot encode message ${val.$typeName} to JSON: value out of range`);
  }
  if (seconds > 0 && nanos < 0 || seconds < 0 && nanos > 0) {
    throw new Error(`cannot encode message ${val.$typeName} to JSON: nanos sign must match seconds sign`);
  }
  let text = val.seconds.toString();
  if (nanos !== 0) {
    let nanosStr = Math.abs(nanos).toString();
    nanosStr = "0".repeat(9 - nanosStr.length) + nanosStr;
    if (nanosStr.substring(3) === "000000") {
      nanosStr = nanosStr.substring(0, 3);
    } else if (nanosStr.substring(6) === "000") {
      nanosStr = nanosStr.substring(0, 6);
    }
    text += "." + nanosStr;
    if (nanos < 0 && seconds == 0) {
      text = "-" + text;
    }
  }
  return text + "s";
}
function fieldMaskToJson(val) {
  return val.paths.map((p) => {
    if (protoSnakeCase(protoCamelCase(p)) !== p) {
      throw new Error(`cannot encode message ${val.$typeName} to JSON: lowerCamelCase of path name "${p}" is irreversible`);
    }
    return protoCamelCase(p);
  }).join(",");
}
function structToJson(val) {
  const json2 = {};
  const keys = Object.keys(val.fields);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    setOwn(json2, key, valueToJson(val.fields[key]));
  }
  return json2;
}
function valueToJson(val) {
  switch (val.kind.case) {
    case "nullValue":
      return null;
    case "numberValue":
      if (!Number.isFinite(val.kind.value)) {
        throw new Error(`${val.$typeName} cannot be NaN or Infinity`);
      }
      return val.kind.value;
    case "boolValue":
      return val.kind.value;
    case "stringValue":
      return val.kind.value;
    case "structValue":
      return structToJson(val.kind.value);
    case "listValue":
      return listValueToJson(val.kind.value);
    default:
      throw new Error(`${val.$typeName} must have a value`);
  }
}
function listValueToJson(val) {
  return val.values.map(valueToJson);
}
function timestampToJson(val) {
  const ms = Number(val.seconds) * 1e3;
  if (ms < timestampMsMin || ms > timestampMsMax) {
    throw new Error(`cannot encode message ${val.$typeName} to JSON: must be from 0001-01-01T00:00:00Z to 9999-12-31T23:59:59Z inclusive`);
  }
  if (val.nanos < 0) {
    throw new Error(`cannot encode message ${val.$typeName} to JSON: nanos must not be negative`);
  }
  if (val.nanos > 999999999) {
    throw new Error(`cannot encode message ${val.$typeName} to JSON: nanos must not be greater than 999999999`);
  }
  let z = "Z";
  if (val.nanos > 0) {
    const nanosStr = (val.nanos + 1e9).toString().substring(1);
    if (nanosStr.substring(3) === "000000") {
      z = "." + nanosStr.substring(0, 3) + "Z";
    } else if (nanosStr.substring(6) === "000") {
      z = "." + nanosStr.substring(0, 6) + "Z";
    } else {
      z = "." + nanosStr + "Z";
    }
  }
  return new Date(ms).toISOString().replace(".000Z", z);
}

// node_modules/@bufbuild/protobuf/dist/esm/from-json.js
var IMPLICIT6 = 2;
function makeReadContext2(options) {
  return Object.assign(Object.assign({ ignoreUnknownFields: false, recursionLimit: 100 }, options), { depth: 0 });
}
function fromJsonString(schema, json2, options) {
  return fromJson(schema, parseJsonString(json2, schema.typeName), options);
}
function fromJson(schema, json2, options) {
  const message = create(schema);
  readMessage(schema, message, json2, options);
  return message;
}
function readMessage(schema, message, json2, options) {
  try {
    compiledReader2(schema)(message, json2, makeReadContext2(options));
  } catch (e) {
    if (isFieldError(e)) {
      throw new Error(`cannot decode ${e.field()} from JSON: ${e.message}`, {
        cause: e
      });
    }
    throw e;
  }
}
var compiledReaders2 = /* @__PURE__ */ new WeakMap();
function compiledReader2(desc) {
  let compiled = compiledReaders2.get(desc);
  if (compiled === void 0) {
    compiled = compileMessage4(desc);
  }
  return compiled;
}
function compileMessage4(desc) {
  const descString = String(desc);
  const readWkt = compileWkt2(desc);
  if (readWkt !== void 0) {
    const compiled2 = (message, json2, ctx) => {
      if (++ctx.depth > ctx.recursionLimit) {
        throw new Error(`cannot decode ${descString} from JSON: maximum recursion depth of ${ctx.recursionLimit} reached`);
      }
      readWkt(message, json2, ctx);
      ctx.depth--;
    };
    compiledReaders2.set(desc, compiled2);
    return compiled2;
  }
  const typeName = desc.typeName;
  const fieldsByJsonKey = /* @__PURE__ */ new Map();
  const compiled = (message, json2, ctx) => {
    var _a;
    if (++ctx.depth > ctx.recursionLimit) {
      throw new Error(`cannot decode ${descString} from JSON: maximum recursion depth of ${ctx.recursionLimit} reached`);
    }
    if (json2 == null || Array.isArray(json2) || typeof json2 != "object") {
      throw new Error(`cannot decode ${descString} from JSON: ${formatVal(json2)}`);
    }
    const oneofSeen = /* @__PURE__ */ new Map();
    const fieldSeen = /* @__PURE__ */ new Set();
    const jsonKeys = Object.keys(json2);
    for (let i = 0; i < jsonKeys.length; i++) {
      const jsonKey = jsonKeys[i];
      const jsonValue = json2[jsonKey];
      const entry = fieldsByJsonKey.get(jsonKey);
      if (entry !== void 0) {
        const field = entry.field;
        if (fieldSeen.has(field)) {
          throw new FieldError(field, "set multiple times");
        }
        fieldSeen.add(field);
        if (entry.oneofScalarNullSkip && jsonValue === null) {
          continue;
        }
        if (entry.oneof) {
          const seen = oneofSeen.get(entry.oneof);
          if (seen !== void 0) {
            throw new FieldError(entry.oneof, `oneof set multiple times by ${seen.name} and ${field.name}`);
          }
          oneofSeen.set(entry.oneof, field);
        }
        entry.read(message, jsonValue, ctx);
      } else {
        const extension = jsonKey.startsWith("[") && jsonKey.endsWith("]") ? (_a = ctx.registry) === null || _a === void 0 ? void 0 : _a.getExtension(jsonKey.substring(1, jsonKey.length - 1)) : void 0;
        if ((extension === null || extension === void 0 ? void 0 : extension.extendee.typeName) == typeName) {
          const [container, field, get] = createExtensionContainer(extension);
          compileFieldReader2(field)(container[unsafeLocal], jsonValue, ctx);
          setExtension(message, extension, get());
        }
        if (extension === void 0 && !ctx.ignoreUnknownFields) {
          throw new Error(`cannot decode ${descString} from JSON: key "${jsonKey}" is unknown`);
        }
      }
    }
    ctx.depth--;
  };
  compiledReaders2.set(desc, compiled);
  for (const field of desc.fields) {
    const entry = {
      read: compileFieldReader2(field),
      field,
      oneof: field.oneof,
      oneofScalarNullSkip: field.oneof !== void 0 && field.fieldKind == "scalar"
    };
    fieldsByJsonKey.set(field.name, entry).set(field.jsonName, entry);
  }
  return compiled;
}
function compileWkt2(desc) {
  if (!desc.typeName.startsWith("google.protobuf.")) {
    return void 0;
  }
  switch (desc.typeName) {
    case "google.protobuf.Any":
      return (message, json2, ctx) => anyFromJson(message, json2, ctx);
    case "google.protobuf.Timestamp":
      return (message, json2) => timestampFromJson(message, json2);
    case "google.protobuf.Duration":
      return (message, json2) => durationFromJson(message, json2);
    case "google.protobuf.FieldMask":
      return (message, json2) => fieldMaskFromJson(message, json2);
    case "google.protobuf.Struct":
      return (message, json2, ctx) => structFromJson(message, json2, ctx);
    case "google.protobuf.Value":
      return (message, json2, ctx) => valueFromJson(message, json2, ctx);
    case "google.protobuf.ListValue":
      return (message, json2, ctx) => listValueFromJson(message, json2, ctx);
    default:
      if (isWrapperDesc(desc)) {
        const valueField = desc.fields[0];
        const localName = valueField.localName;
        const scalar = valueField.scalar;
        const longAsString = valueField.longAsString;
        const readScalar = compileScalarConverter(valueField);
        return (message, json2) => {
          if (json2 === null) {
            message[localName] = scalarZeroValue(scalar, longAsString);
          } else {
            message[localName] = readScalar(json2);
          }
        };
      }
      return void 0;
  }
}
function compileFieldReader2(field) {
  switch (field.fieldKind) {
    case "scalar":
      return compileScalarFieldReader2(field);
    case "enum":
      return compileEnumFieldReader2(field);
    case "message":
      return compileMessageFieldReader2(field);
    case "list":
      return compileListFieldReader2(field);
    case "map":
      return compileMapFieldReader2(field);
  }
}
function compileScalarFieldReader2(field) {
  const readScalar = compileScalarConverter(field);
  const localName = field.localName;
  if (field.oneof) {
    const oneofLocalName = field.oneof.localName;
    return (message, json2) => {
      message[oneofLocalName] = {
        case: localName,
        value: readScalar(json2)
      };
    };
  }
  const clear = compileClear(field);
  return (message, json2) => {
    if (json2 === null) {
      clear(message);
    } else {
      message[localName] = readScalar(json2);
    }
  };
}
function compileClear(field) {
  const localName = field.localName;
  if (field.presence != IMPLICIT6) {
    return (message) => {
      delete message[localName];
    };
  }
  if (field.fieldKind == "enum") {
    const zero = field.enum.values[0].number;
    return (message) => {
      message[localName] = zero;
    };
  }
  const scalar = field.scalar;
  const longAsString = field.longAsString;
  return (message) => {
    message[localName] = scalarZeroValue(scalar, longAsString);
  };
}
function compileEnumFieldReader2(field) {
  const readEnumValue = compileEnumConverter(field.enum);
  const checkEnum = compileEnumCheck(field.enum);
  const localName = field.localName;
  const nullResets = field.enum.typeName != "google.protobuf.NullValue";
  if (field.oneof) {
    const oneofLocalName = field.oneof.localName;
    return (message, json2, ctx) => {
      if (json2 === null && nullResets) {
        const oneof = message[oneofLocalName];
        if (oneof.case === localName) {
          message[oneofLocalName] = { case: void 0 };
        }
        return;
      }
      const value = readEnumValue(json2, ctx.ignoreUnknownFields);
      if (value === tokenIgnoredUnknownEnum) {
        return;
      }
      const check = checkEnum(value);
      if (check !== true) {
        throw new FieldError(field, reasonSingular(field, value, check));
      }
      message[oneofLocalName] = { case: localName, value };
    };
  }
  const clear = compileClear(field);
  return (message, json2, ctx) => {
    if (json2 === null && nullResets) {
      clear(message);
      return;
    }
    const value = readEnumValue(json2, ctx.ignoreUnknownFields);
    if (value === tokenIgnoredUnknownEnum) {
      return;
    }
    const check = checkEnum(value);
    if (check !== true) {
      throw new FieldError(field, reasonSingular(field, value, check));
    }
    message[localName] = value;
  };
}
function compileMessageFieldReader2(field) {
  const localName = field.localName;
  const { toMessage, toLocal } = localMessageMapper(field);
  const readChild = compiledReader2(field.message);
  const nullResets = field.message.typeName != "google.protobuf.Value";
  if (field.oneof) {
    const oneofLocalName = field.oneof.localName;
    return (message, json2, ctx) => {
      const oneof = message[oneofLocalName];
      if (json2 === null && nullResets) {
        if (oneof.case === localName) {
          message[oneofLocalName] = { case: void 0 };
        }
        return;
      }
      const child = toMessage(oneof.case === localName ? oneof.value : void 0);
      readChild(child, json2, ctx);
      message[oneofLocalName] = { case: localName, value: toLocal(child) };
    };
  }
  return (message, json2, ctx) => {
    if (json2 === null && nullResets) {
      delete message[localName];
      return;
    }
    const child = toMessage(message[localName]);
    readChild(child, json2, ctx);
    message[localName] = toLocal(child);
  };
}
function compileListFieldReader2(field) {
  const localName = field.localName;
  const readItem = compileListItemReader(field);
  return (message, json2, ctx) => {
    if (json2 === null) {
      return;
    }
    if (!Array.isArray(json2)) {
      throw new FieldError(field, "expected Array, got " + formatVal(json2));
    }
    const items = message[localName];
    for (let i = 0; i < json2.length; i++) {
      const value = readItem(json2[i], ctx, items.length);
      if (value !== tokenIgnoredUnknownEnum) {
        items.push(value);
      }
    }
  };
}
function compileListItemReader(field) {
  switch (field.listKind) {
    case "scalar": {
      const parseScalar = compileScalarParse(field);
      const checkValue = checkScalarValue(field.scalar);
      const toLocal = compileScalarToLocal(field);
      return (json2, ctx, index) => {
        if (json2 === null) {
          throw new FieldError(field, "list item must not be null");
        }
        const value = parseScalar(json2);
        const check = checkValue(value);
        if (check !== true) {
          throw new FieldError(field, `list item #${index + 1}: ${reasonSingular(field, value, check)}`);
        }
        return toLocal(value);
      };
    }
    case "enum": {
      const readEnumValue = compileEnumConverter(field.enum);
      const checkEnum = compileEnumCheck(field.enum);
      const nullResets = field.enum.typeName != "google.protobuf.NullValue";
      return (json2, ctx, index) => {
        if (json2 === null && nullResets) {
          throw new FieldError(field, "list item must not be null");
        }
        const value = readEnumValue(json2, ctx.ignoreUnknownFields);
        if (value === tokenIgnoredUnknownEnum) {
          return value;
        }
        const check = checkEnum(value);
        if (check !== true) {
          throw new FieldError(field, `list item #${index + 1}: ${reasonSingular(field, value, check)}`);
        }
        return value;
      };
    }
    case "message": {
      const { toMessage, toLocal } = localMessageMapper(field);
      const readChild = compiledReader2(field.message);
      const nullResets = field.message.typeName != "google.protobuf.Value";
      return (json2, ctx) => {
        if (json2 === null && nullResets) {
          throw new FieldError(field, "list item must not be null");
        }
        const child = toMessage(void 0);
        readChild(child, json2, ctx);
        return toLocal(child);
      };
    }
  }
}
function compileMapFieldReader2(field) {
  const localName = field.localName;
  const mapKey = field.mapKey;
  const parseMapKey = compileMapKeyParse(mapKey);
  const checkMapKey = checkScalarValue(mapKey);
  let parseValue;
  let checkValue;
  let toLocalValue = (value) => value;
  let nullResets = true;
  switch (field.mapKind) {
    case "scalar": {
      parseValue = compileScalarParse(field);
      checkValue = checkScalarValue(field.scalar);
      toLocalValue = compileScalarToLocal(field);
      break;
    }
    case "enum": {
      const readEnumValue = compileEnumConverter(field.enum);
      parseValue = (json2, ctx) => readEnumValue(json2, ctx.ignoreUnknownFields);
      checkValue = compileEnumCheck(field.enum);
      nullResets = field.enum.typeName != "google.protobuf.NullValue";
      break;
    }
    case "message": {
      const { toMessage, toLocal } = localMessageMapper(field);
      const readChild = compiledReader2(field.message);
      nullResets = field.message.typeName != "google.protobuf.Value";
      parseValue = (json2, ctx) => {
        const child = toMessage(void 0);
        readChild(child, json2, ctx);
        return toLocal(child);
      };
      break;
    }
  }
  return (message, json2, ctx) => {
    if (json2 === null) {
      return;
    }
    if (typeof json2 != "object" || Array.isArray(json2)) {
      throw new FieldError(field, "expected object, got " + formatVal(json2));
    }
    const record = message[localName];
    const seen = /* @__PURE__ */ new Set();
    const jsonMapKeys = Object.keys(json2);
    for (let i = 0; i < jsonMapKeys.length; i++) {
      const jsonMapKey = jsonMapKeys[i];
      const jsonMapValue = json2[jsonMapKey];
      const key = parseMapKey(jsonMapKey);
      if (seen.has(key)) {
        throw new FieldError(field, `duplicate map key "${jsonMapKey}"`);
      }
      seen.add(key);
      if (jsonMapValue === null && nullResets) {
        throw new FieldError(field, "map value must not be null");
      }
      const value = parseValue(jsonMapValue, ctx);
      if (value === tokenIgnoredUnknownEnum) {
        continue;
      }
      const checkKey = checkMapKey(key);
      if (checkKey !== true) {
        throw new FieldError(field, `invalid map key: ${reasonSingular({ scalar: mapKey }, key, checkKey)}`);
      }
      if (checkValue !== void 0) {
        const check = checkValue(value);
        if (check !== true) {
          throw new FieldError(field, `map entry ${formatVal(key)}: ${reasonSingular(field, value, check)}`);
        }
      }
      setOwn(record, key, toLocalValue(value));
    }
  };
}
var tokenIgnoredUnknownEnum = Symbol();
function compileEnumConverter(desc) {
  const zero = desc.values[0].number;
  const numbers = /* @__PURE__ */ new Map();
  for (const value of desc.values) {
    numbers.set(value.jsonName, value.number);
  }
  for (const value of desc.values) {
    numbers.set(value.name, value.number);
  }
  return (json2, ignoreUnknownFields) => {
    if (json2 === null) {
      return zero;
    }
    switch (typeof json2) {
      case "number":
        if (Number.isInteger(json2)) {
          return json2;
        }
        break;
      case "string": {
        const number = numbers.get(json2);
        if (number !== void 0) {
          return number;
        }
        if (ignoreUnknownFields) {
          return tokenIgnoredUnknownEnum;
        }
        break;
      }
    }
    throw new Error(`cannot decode ${desc} from JSON: ${formatVal(json2)}`);
  };
}
function compileEnumCheck(desc) {
  if (desc.open) {
    return checkScalarValue(ScalarType.INT32);
  }
  const values = desc.values;
  return (value) => values.some((v) => v.number === value);
}
function compileScalarConverter(field) {
  const parseScalar = compileScalarParse(field);
  const checkValue = checkScalarValue(field.scalar);
  const toLocal = compileScalarToLocal(field);
  return (json2) => {
    const value = parseScalar(json2);
    const check = checkValue(value);
    if (check !== true) {
      throw new FieldError(field, reasonSingular(field, value, check));
    }
    return toLocal(value);
  };
}
function compileScalarParse(field) {
  switch (field.scalar) {
    // float, double: JSON value will be a number or one of the special string values "NaN", "Infinity", and "-Infinity".
    // Either numbers or strings are accepted. Exponent notation is also accepted.
    case ScalarType.DOUBLE:
    case ScalarType.FLOAT:
      return (json2) => {
        if (json2 === "NaN")
          return NaN;
        if (json2 === "Infinity")
          return Number.POSITIVE_INFINITY;
        if (json2 === "-Infinity")
          return Number.NEGATIVE_INFINITY;
        if (typeof json2 == "number") {
          if (Number.isNaN(json2)) {
            throw new FieldError(field, "unexpected NaN number");
          }
          if (!Number.isFinite(json2)) {
            throw new FieldError(field, "unexpected infinite number");
          }
          return json2;
        }
        if (typeof json2 == "string") {
          if (json2 === "") {
            return json2;
          }
          if (json2.trim().length !== json2.length) {
            return json2;
          }
          const float = Number(json2);
          if (!Number.isFinite(float)) {
            return json2;
          }
          return float;
        }
        return json2;
      };
    // int32, fixed32, uint32: JSON value will be a decimal number. Either numbers or strings are accepted.
    case ScalarType.INT32:
    case ScalarType.FIXED32:
    case ScalarType.SFIXED32:
    case ScalarType.SINT32:
    case ScalarType.UINT32:
      return int32FromJson;
    // bytes: JSON value will be the data encoded as a string using standard base64 encoding with paddings.
    // Either standard or URL-safe base64 encoding with/without paddings are accepted.
    case ScalarType.BYTES:
      return (json2) => {
        if (typeof json2 == "string") {
          if (json2 === "") {
            return new Uint8Array(0);
          }
          try {
            return base64Decode(json2);
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            throw new FieldError(field, message);
          }
        }
        return json2;
      };
    // int64, sfixed64, sint64, fixed64, uint64: The validation step accepts
    // string and number. string, bool: no conversion.
    default:
      return (json2) => json2;
  }
}
function compileScalarToLocal(field) {
  const longAsString = field.fieldKind !== "map" && field.longAsString;
  switch (field.scalar) {
    case ScalarType.INT64:
    case ScalarType.SFIXED64:
    case ScalarType.SINT64:
      if (longAsString) {
        return (value) => String(value);
      }
      return (value) => typeof value == "string" || typeof value == "number" ? protoInt64.parse(value) : value;
    case ScalarType.FIXED64:
    case ScalarType.UINT64:
      if (longAsString) {
        return (value) => String(value);
      }
      return (value) => typeof value == "string" || typeof value == "number" ? protoInt64.uParse(value) : value;
    default:
      return (value) => value;
  }
}
function compileMapKeyParse(type) {
  switch (type) {
    case ScalarType.BOOL:
      return (jsonString) => {
        switch (jsonString) {
          case "true":
            return true;
          case "false":
            return false;
        }
        return jsonString;
      };
    case ScalarType.INT32:
    case ScalarType.FIXED32:
    case ScalarType.UINT32:
    case ScalarType.SFIXED32:
    case ScalarType.SINT32:
      return int32FromJson;
    case ScalarType.INT64:
    case ScalarType.SINT64:
    case ScalarType.SFIXED64:
    case ScalarType.UINT64:
    case ScalarType.FIXED64:
      return (jsonString) => /^-?0+$/.test(jsonString) ? "0" : jsonString.replace(/^(-?)0+(?=\d)/, "$1");
    default:
      return (jsonString) => jsonString;
  }
}
function int32FromJson(json2) {
  if (typeof json2 == "string") {
    if (json2 === "") {
      return json2;
    }
    if (json2.trim().length !== json2.length) {
      return json2;
    }
    const num = Number(json2);
    if (Number.isNaN(num)) {
      return json2;
    }
    return num;
  }
  return json2;
}
function parseJsonString(jsonString, typeName) {
  let json2;
  try {
    json2 = JSON.parse(jsonString);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(
      `cannot decode message ${typeName} from JSON: ${message}`,
      // @ts-expect-error we use the ES2022 error CTOR option "cause" for better stack traces
      { cause: e }
    );
  }
  checkDuplicateKeys(jsonString, typeName);
  return json2;
}
function checkDuplicateKeys(jsonString, typeName) {
  const stack = [];
  let expectKey = false;
  let i = 0;
  while (i < jsonString.length) {
    switch (jsonString[i]) {
      case "{":
        stack.push(/* @__PURE__ */ new Set());
        expectKey = true;
        i++;
        break;
      case "[":
        stack.push(null);
        expectKey = false;
        i++;
        break;
      case "}":
      case "]":
        stack.pop();
        expectKey = false;
        i++;
        break;
      case ",":
        expectKey = stack[stack.length - 1] != null;
        i++;
        break;
      case ":":
        expectKey = false;
        i++;
        break;
      case '"': {
        const open = i++;
        let escaped = false;
        while (i < jsonString.length) {
          if (jsonString[i] == "\\") {
            escaped = true;
            i += 2;
            continue;
          }
          if (jsonString[i] == '"') {
            break;
          }
          i++;
        }
        const close = i++;
        const seen = stack[stack.length - 1];
        if (expectKey && seen) {
          const name = escaped ? JSON.parse(jsonString.substring(open, close + 1)) : jsonString.substring(open + 1, close);
          if (seen.has(name)) {
            throw new Error(`cannot decode message ${typeName} from JSON: duplicate object key "${name}"`);
          }
          seen.add(name);
        }
        expectKey = false;
        break;
      }
      default:
        i++;
        break;
    }
  }
}
function anyFromJson(any, json2, ctx) {
  var _a;
  if (json2 === null || Array.isArray(json2) || typeof json2 != "object") {
    throw new Error(`cannot decode message ${any.$typeName} from JSON: expected object but got ${formatVal(json2)}`);
  }
  if (Object.keys(json2).length == 0) {
    return;
  }
  const typeUrl = json2["@type"];
  if (typeof typeUrl != "string" || typeUrl == "") {
    throw new Error(`cannot decode message ${any.$typeName} from JSON: "@type" is empty`);
  }
  const typeName = typeUrl.includes("/") ? typeUrl.substring(typeUrl.lastIndexOf("/") + 1) : typeUrl;
  if (!typeName.length) {
    throw new Error(`cannot decode message ${any.$typeName} from JSON: "@type" is invalid`);
  }
  const desc = (_a = ctx.registry) === null || _a === void 0 ? void 0 : _a.getMessage(typeName);
  if (!desc) {
    throw new Error(`cannot decode message ${any.$typeName} from JSON: ${typeUrl} is not in the type registry`);
  }
  const message = create(desc);
  if (hasCustomJsonRepresentation(desc) && Object.prototype.hasOwnProperty.call(json2, "value")) {
    compiledReader2(desc)(message, json2.value, ctx);
  } else {
    const copy = {};
    for (const key of Object.keys(json2)) {
      if (key !== "@type") {
        setOwn(copy, key, json2[key]);
      }
    }
    compiledReader2(desc)(message, copy, ctx);
  }
  anyPack(desc, message, any);
}
function timestampFromJson(timestamp, json2) {
  if (typeof json2 !== "string") {
    throw new Error(`cannot decode message ${timestamp.$typeName} from JSON: ${formatVal(json2)}`);
  }
  const matches = json2.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?(?:Z|([+-][0-9][0-9]:[0-9][0-9]))$/);
  if (!matches) {
    throw new Error(`cannot decode message ${timestamp.$typeName} from JSON: invalid RFC 3339 string`);
  }
  const ms = Date.parse(
    // biome-ignore format: want this to read well
    matches[1] + "-" + matches[2] + "-" + matches[3] + "T" + matches[4] + ":" + matches[5] + ":" + matches[6] + (matches[8] ? matches[8] : "Z")
  );
  if (Number.isNaN(ms)) {
    throw new Error(`cannot decode message ${timestamp.$typeName} from JSON: invalid RFC 3339 string`);
  }
  if (ms < timestampMsMin || ms > timestampMsMax) {
    throw new Error(`cannot decode message ${timestamp.$typeName} from JSON: must be from 0001-01-01T00:00:00Z to 9999-12-31T23:59:59Z inclusive`);
  }
  timestamp.seconds = protoInt64.parse(ms / 1e3);
  timestamp.nanos = 0;
  if (matches[7]) {
    timestamp.nanos = parseInt("1" + matches[7] + "0".repeat(9 - matches[7].length)) - 1e9;
  }
}
function durationFromJson(duration, json2) {
  if (typeof json2 !== "string") {
    throw new Error(`cannot decode message ${duration.$typeName} from JSON: ${formatVal(json2)}`);
  }
  const match = json2.match(/^(-?[0-9]+)(?:\.([0-9]+))?s/);
  if (match === null) {
    throw new Error(`cannot decode message ${duration.$typeName} from JSON: ${formatVal(json2)}`);
  }
  const longSeconds = Number(match[1]);
  if (longSeconds > durationSecondsMax || longSeconds < durationSecondsMin) {
    throw new Error(`cannot decode message ${duration.$typeName} from JSON: ${formatVal(json2)}`);
  }
  duration.seconds = protoInt64.parse(longSeconds);
  if (typeof match[2] !== "string") {
    return;
  }
  const nanosStr = match[2] + "0".repeat(9 - match[2].length);
  duration.nanos = parseInt(nanosStr);
  if (longSeconds < 0 || Object.is(longSeconds, -0)) {
    duration.nanos = -duration.nanos;
  }
}
function fieldMaskFromJson(fieldMask, json2) {
  if (typeof json2 !== "string") {
    throw new Error(`cannot decode message ${fieldMask.$typeName} from JSON: ${formatVal(json2)}`);
  }
  if (json2 === "") {
    return;
  }
  fieldMask.paths = json2.split(",").map((path2) => {
    if (path2.includes("_")) {
      throw new Error(`cannot decode message ${fieldMask.$typeName} from JSON: path names must be lowerCamelCase`);
    }
    return protoSnakeCase(path2);
  });
}
function structFromJson(struct, json2, ctx) {
  if (typeof json2 != "object" || json2 == null || Array.isArray(json2)) {
    throw new Error(`cannot decode message ${struct.$typeName} from JSON ${formatVal(json2)}`);
  }
  const keys = Object.keys(json2);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const parsedValue = create(ValueSchema);
    valueFromJson(parsedValue, json2[key], ctx);
    setOwn(struct.fields, key, parsedValue);
  }
}
function valueFromJson(value, json2, ctx) {
  if (++ctx.depth > ctx.recursionLimit) {
    throw new Error(`cannot decode ${value.$typeName} from JSON: maximum recursion depth of ${ctx.recursionLimit} reached`);
  }
  switch (typeof json2) {
    case "number":
      value.kind = { case: "numberValue", value: json2 };
      break;
    case "string":
      value.kind = { case: "stringValue", value: json2 };
      break;
    case "boolean":
      value.kind = { case: "boolValue", value: json2 };
      break;
    case "object":
      if (json2 === null) {
        value.kind = { case: "nullValue", value: NullValue.NULL_VALUE };
      } else if (Array.isArray(json2)) {
        const listValue = create(ListValueSchema);
        listValueFromJson(listValue, json2, ctx);
        value.kind = { case: "listValue", value: listValue };
      } else {
        const struct = create(StructSchema);
        structFromJson(struct, json2, ctx);
        value.kind = { case: "structValue", value: struct };
      }
      break;
    default:
      throw new Error(`cannot decode message ${value.$typeName} from JSON ${formatVal(json2)}`);
  }
  ctx.depth--;
  return value;
}
function listValueFromJson(listValue, json2, ctx) {
  if (!Array.isArray(json2)) {
    throw new Error(`cannot decode message ${listValue.$typeName} from JSON ${formatVal(json2)}`);
  }
  for (let i = 0; i < json2.length; i++) {
    const value = create(ValueSchema);
    valueFromJson(value, json2[i], ctx);
    listValue.values.push(value);
  }
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/code-string.js
function codeToString(value) {
  const name = Code[value];
  if (typeof name != "string") {
    return value.toString();
  }
  return name[0].toLowerCase() + name.substring(1).replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
}
var stringToCode;
function codeFromString(value) {
  if (!stringToCode) {
    stringToCode = /* @__PURE__ */ new Map();
    for (const value2 of Object.values(Code)) {
      if (typeof value2 == "string") {
        continue;
      }
      stringToCode.set(codeToString(value2), value2);
    }
  }
  return stringToCode.get(value);
}

// node_modules/@connectrpc/connect/dist/esm/connect-error.js
var ConnectError = class _ConnectError extends Error {
  /**
   * Create a new ConnectError.
   * If no code is provided, code "unknown" is used.
   * Outgoing details are only relevant for the server side - a service may
   * raise an error with details, and it is up to the protocol implementation
   * to encode and send the details along with the error.
   */
  constructor(message, code = Code.Unknown, metadata, outgoingDetails, cause) {
    super(createMessage(message, code));
    this.name = "ConnectError";
    this.isWireError = false;
    Object.setPrototypeOf(this, new.target.prototype);
    this.rawMessage = message;
    this.code = code;
    this.metadata = new Headers(metadata !== null && metadata !== void 0 ? metadata : {});
    this.details = outgoingDetails !== null && outgoingDetails !== void 0 ? outgoingDetails : [];
    this.cause = cause;
  }
  /**
   * Convert any value - typically a caught error into a ConnectError,
   * following these rules:
   * - If the value is already a ConnectError, return it as is.
   * - If the value is an AbortError or TimeoutError from the fetch API, return
   *   the message of the error with code Canceled.
   * - For other Errors, return the error message with code Unknown by default.
   * - For other values, return the values String representation as a message,
   *   with the code Unknown by default.
   * The original value will be used for the "cause" property for the new
   * ConnectError.
   */
  static from(reason, code = Code.Unknown) {
    if (reason instanceof _ConnectError) {
      return reason;
    }
    if (reason instanceof Error) {
      if (reason.name == "AbortError" || reason.name == "TimeoutError") {
        return new _ConnectError(reason.message, Code.Canceled);
      }
      return new _ConnectError(reason.message, code, void 0, void 0, reason);
    }
    return new _ConnectError(String(reason), code, void 0, void 0, reason);
  }
  static [Symbol.hasInstance](v) {
    if (!(v instanceof Error)) {
      return false;
    }
    if (Object.getPrototypeOf(v) === _ConnectError.prototype) {
      return true;
    }
    return v.name === "ConnectError" && "code" in v && typeof v.code === "number" && "metadata" in v && "details" in v && Array.isArray(v.details) && "rawMessage" in v && typeof v.rawMessage == "string" && "cause" in v;
  }
  findDetails(typeOrRegistry) {
    const registry = typeOrRegistry.kind === "message" ? {
      getMessage: (typeName) => typeName === typeOrRegistry.typeName ? typeOrRegistry : void 0
    } : typeOrRegistry;
    const details = [];
    for (const data of this.details) {
      if ("desc" in data) {
        if (registry.getMessage(data.desc.typeName)) {
          details.push(create(data.desc, data.value));
        }
        continue;
      }
      const desc = registry.getMessage(data.type);
      if (desc) {
        try {
          details.push(fromBinary(desc, data.value));
        } catch (_) {
        }
      }
    }
    return details;
  }
};
function createMessage(message, code) {
  return message.length ? `[${codeToString(code)}] ${message}` : `[${codeToString(code)}]`;
}

// node_modules/@connectrpc/connect/dist/esm/http-headers.js
function appendHeaders(...headers) {
  const h = new Headers();
  for (const e of headers) {
    e.forEach((value, key) => {
      h.append(key, value);
    });
  }
  return h;
}

// node_modules/@connectrpc/connect/dist/esm/any-client.js
function makeAnyClient(service, createMethod) {
  const client = {};
  for (const desc of service.methods) {
    const method = createMethod(desc);
    if (method != null) {
      client[desc.localName] = method;
    }
  }
  return client;
}

// node_modules/@connectrpc/connect/dist/esm/protocol/compression.js
var compressedFlag = 1;

// node_modules/@connectrpc/connect/dist/esm/protocol/limit-io.js
function assertWriteMaxBytes(writeMaxBytes, bytesWritten) {
  if (bytesWritten > writeMaxBytes) {
    throw new ConnectError(`message size ${bytesWritten} is larger than configured writeMaxBytes ${writeMaxBytes}`, Code.ResourceExhausted);
  }
}
function assertReadMaxBytes(readMaxBytes, bytesRead, totalSizeKnown = false) {
  if (bytesRead > readMaxBytes) {
    let message = `message size is larger than configured readMaxBytes ${readMaxBytes}`;
    if (totalSizeKnown) {
      message = `message size ${bytesRead} is larger than configured readMaxBytes ${readMaxBytes}`;
    }
    throw new ConnectError(message, Code.ResourceExhausted);
  }
}

// node_modules/@connectrpc/connect/dist/esm/protocol/envelope.js
function createEnvelopeDecoder(readMaxBytes) {
  return new EnvelopeDecoderImpl(readMaxBytes);
}
var EnvelopeDecoderImpl = class {
  constructor(readMaxBytes) {
    this.readMaxBytes = readMaxBytes;
    this.header = new Uint8Array(5);
    this.headerView = new DataView(this.header.buffer);
    this.buf = [];
  }
  get byteLength() {
    return this.buf.reduce((a, b) => a + b.byteLength, 0);
  }
  decode(chunk) {
    this.buf.push(chunk);
    const envs = [];
    for (; ; ) {
      let env = this.pop();
      if (!env) {
        break;
      }
      envs.push(env);
    }
    return envs;
  }
  // consume an enveloped message
  pop() {
    if (!this.env) {
      this.env = this.head();
      if (!this.env) {
        return void 0;
      }
    }
    if (this.cons(this.env.data)) {
      const env = this.env;
      this.env = void 0;
      return env;
    }
    return void 0;
  }
  // consume header
  head() {
    if (!this.cons(this.header)) {
      return void 0;
    }
    const flags = this.headerView.getUint8(0);
    const length = this.headerView.getUint32(1);
    assertReadMaxBytes(this.readMaxBytes, length, true);
    return {
      flags,
      data: new Uint8Array(length)
    };
  }
  // consume from buffer, fill target
  cons(target) {
    const wantLength = target.byteLength;
    if (this.byteLength < wantLength) {
      return false;
    }
    let offset = 0;
    while (offset < wantLength) {
      const chunk = this.buf.shift();
      if (chunk.byteLength > wantLength - offset) {
        target.set(chunk.subarray(0, wantLength - offset), offset);
        this.buf.unshift(chunk.subarray(wantLength - offset));
        offset += wantLength - offset;
      } else {
        target.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    return true;
  }
};
function createEnvelopeReadableStream(stream2) {
  let reader;
  const buffer = createEnvelopeDecoder(4294967295);
  return new ReadableStream({
    start() {
      reader = stream2.getReader();
    },
    async pull(controller) {
      let enqueuedOnce = false;
      while (!enqueuedOnce) {
        const result = await reader.read();
        if (result.done) {
          if (buffer.byteLength > 0) {
            controller.error(new ConnectError("protocol error: incomplete envelope", Code.Internal));
          }
          controller.close();
        } else {
          for (const env of buffer.decode(result.value)) {
            controller.enqueue(env);
            enqueuedOnce = true;
          }
        }
      }
    }
  });
}
async function envelopeCompress(envelope, compression, compressMinBytes) {
  let { flags, data } = envelope;
  if ((flags & compressedFlag) === compressedFlag) {
    throw new ConnectError("invalid envelope, already compressed", Code.Internal);
  }
  if (compression && data.byteLength >= compressMinBytes) {
    data = await compression.compress(data);
    flags = flags | compressedFlag;
  }
  return { data, flags };
}
async function envelopeDecompress(envelope, compression, readMaxBytes) {
  let { flags, data } = envelope;
  if ((flags & compressedFlag) === compressedFlag) {
    if (!compression) {
      throw new ConnectError("received compressed envelope, but do not know how to decompress", Code.Internal);
    }
    data = await compression.decompress(data, readMaxBytes);
    flags = flags ^ compressedFlag;
  }
  return { data, flags };
}
function encodeEnvelope(flags, data) {
  const bytes = new Uint8Array(data.length + 5);
  bytes.set(data, 5);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  v.setUint8(0, flags);
  v.setUint32(1, data.length);
  return bytes;
}

// node_modules/@connectrpc/connect/dist/esm/protocol/async-iterable.js
var __asyncValues = function(o) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var m = o[Symbol.asyncIterator], i;
  return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function() {
    return this;
  }, i);
  function verb(n) {
    i[n] = o[n] && function(v) {
      return new Promise(function(resolve, reject) {
        v = o[n](v), settle(resolve, reject, v.done, v.value);
      });
    };
  }
  function settle(resolve, reject, d, v) {
    Promise.resolve(v).then(function(v2) {
      resolve({ value: v2, done: d });
    }, reject);
  }
};
var __await = function(v) {
  return this instanceof __await ? (this.v = v, this) : new __await(v);
};
var __asyncGenerator = function(thisArg, _arguments, generator) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var g = generator.apply(thisArg, _arguments || []), i, q = [];
  return i = Object.create((typeof AsyncIterator === "function" ? AsyncIterator : Object).prototype), verb("next"), verb("throw"), verb("return", awaitReturn), i[Symbol.asyncIterator] = function() {
    return this;
  }, i;
  function awaitReturn(f) {
    return function(v) {
      return Promise.resolve(v).then(f, reject);
    };
  }
  function verb(n, f) {
    if (g[n]) {
      i[n] = function(v) {
        return new Promise(function(a, b) {
          q.push([n, v, a, b]) > 1 || resume(n, v);
        });
      };
      if (f) i[n] = f(i[n]);
    }
  }
  function resume(n, v) {
    try {
      step(g[n](v));
    } catch (e) {
      settle(q[0][3], e);
    }
  }
  function step(r) {
    r.value instanceof __await ? Promise.resolve(r.value.v).then(fulfill, reject) : settle(q[0][2], r);
  }
  function fulfill(value) {
    resume("next", value);
  }
  function reject(value) {
    resume("throw", value);
  }
  function settle(f, v) {
    if (f(v), q.shift(), q.length) resume(q[0][0], q[0][1]);
  }
};
var __asyncDelegator = function(o) {
  var i, p;
  return i = {}, verb("next"), verb("throw", function(e) {
    throw e;
  }), verb("return"), i[Symbol.iterator] = function() {
    return this;
  }, i;
  function verb(n, f) {
    i[n] = o[n] ? function(v) {
      return (p = !p) ? { value: __await(o[n](v)), done: false } : f ? f(v) : v;
    } : f;
  }
};
function pipeTo(source, ...rest) {
  const [transforms, sink, opt] = pickTransformsAndSink(rest);
  let iterable = source;
  let abortable;
  if ((opt === null || opt === void 0 ? void 0 : opt.propagateDownStreamError) === true) {
    iterable = abortable = makeIterableAbortable(iterable);
  }
  iterable = pipe(iterable, ...transforms, { propagateDownStreamError: false });
  return sink(iterable).catch((reason) => {
    if (abortable) {
      return abortable.abort(reason).then(() => Promise.reject(reason));
    }
    return Promise.reject(reason);
  });
}
function pickTransformsAndSink(rest) {
  let opt;
  if (typeof rest[rest.length - 1] != "function") {
    opt = rest.pop();
  }
  const sink = rest.pop();
  return [rest, sink, opt];
}
function sinkAllBytes(readMaxBytes, lengthHint) {
  return async (iterable) => await readAllBytes(iterable, readMaxBytes, lengthHint);
}
function pipe(source, ...rest) {
  return __asyncGenerator(this, arguments, function* pipe_1() {
    var _a;
    const [transforms, opt] = pickTransforms(rest);
    let abortable;
    const sourceIt = source[Symbol.asyncIterator]();
    const cachedSource = {
      [Symbol.asyncIterator]() {
        return sourceIt;
      }
    };
    let iterable = cachedSource;
    if ((opt === null || opt === void 0 ? void 0 : opt.propagateDownStreamError) === true) {
      iterable = abortable = makeIterableAbortable(iterable);
    }
    for (const t of transforms) {
      iterable = t(iterable);
    }
    const it = iterable[Symbol.asyncIterator]();
    try {
      for (; ; ) {
        const r = yield __await(it.next());
        if (r.done === true) {
          break;
        }
        if (!abortable) {
          yield yield __await(r.value);
          continue;
        }
        try {
          yield yield __await(r.value);
        } catch (e) {
          yield __await(abortable.abort(e));
          throw e;
        }
      }
    } finally {
      if ((opt === null || opt === void 0 ? void 0 : opt.propagateDownStreamError) === true) {
        (_a = sourceIt.return) === null || _a === void 0 ? void 0 : _a.call(sourceIt).catch(() => {
        });
      }
    }
  });
}
function pickTransforms(rest) {
  let opt;
  if (typeof rest[rest.length - 1] != "function") {
    opt = rest.pop();
  }
  return [rest, opt];
}
function transformSerializeEnvelope(serialization, endStreamFlag2, endSerialization) {
  if (endStreamFlag2 === void 0 || endSerialization === void 0) {
    return function(iterable) {
      return __asyncGenerator(this, arguments, function* () {
        var _a, e_4, _b, _c;
        try {
          for (var _d = true, iterable_4 = __asyncValues(iterable), iterable_4_1; iterable_4_1 = yield __await(iterable_4.next()), _a = iterable_4_1.done, !_a; _d = true) {
            _c = iterable_4_1.value;
            _d = false;
            const chunk = _c;
            const data = serialization.serialize(chunk);
            yield yield __await({ flags: 0, data });
          }
        } catch (e_4_1) {
          e_4 = { error: e_4_1 };
        } finally {
          try {
            if (!_d && !_a && (_b = iterable_4.return)) yield __await(_b.call(iterable_4));
          } finally {
            if (e_4) throw e_4.error;
          }
        }
      });
    };
  }
  return function(iterable) {
    return __asyncGenerator(this, arguments, function* () {
      var _a, e_5, _b, _c;
      try {
        for (var _d = true, iterable_5 = __asyncValues(iterable), iterable_5_1; iterable_5_1 = yield __await(iterable_5.next()), _a = iterable_5_1.done, !_a; _d = true) {
          _c = iterable_5_1.value;
          _d = false;
          const chunk = _c;
          let data;
          let flags = 0;
          if (chunk.end) {
            flags = flags | endStreamFlag2;
            data = endSerialization.serialize(chunk.value);
          } else {
            data = serialization.serialize(chunk.value);
          }
          yield yield __await({ flags, data });
        }
      } catch (e_5_1) {
        e_5 = { error: e_5_1 };
      } finally {
        try {
          if (!_d && !_a && (_b = iterable_5.return)) yield __await(_b.call(iterable_5));
        } finally {
          if (e_5) throw e_5.error;
        }
      }
    });
  };
}
function transformParseEnvelope(serialization, endStreamFlag2, endSerialization) {
  if (endSerialization && endStreamFlag2 !== void 0) {
    return function(iterable) {
      return __asyncGenerator(this, arguments, function* () {
        var _a, e_6, _b, _c;
        try {
          for (var _d = true, iterable_6 = __asyncValues(iterable), iterable_6_1; iterable_6_1 = yield __await(iterable_6.next()), _a = iterable_6_1.done, !_a; _d = true) {
            _c = iterable_6_1.value;
            _d = false;
            const { flags, data } = _c;
            if ((flags & endStreamFlag2) === endStreamFlag2) {
              yield yield __await({ value: endSerialization.parse(data), end: true });
            } else {
              yield yield __await({ value: serialization.parse(data), end: false });
            }
          }
        } catch (e_6_1) {
          e_6 = { error: e_6_1 };
        } finally {
          try {
            if (!_d && !_a && (_b = iterable_6.return)) yield __await(_b.call(iterable_6));
          } finally {
            if (e_6) throw e_6.error;
          }
        }
      });
    };
  }
  return function(iterable) {
    return __asyncGenerator(this, arguments, function* () {
      var _a, e_7, _b, _c;
      try {
        for (var _d = true, iterable_7 = __asyncValues(iterable), iterable_7_1; iterable_7_1 = yield __await(iterable_7.next()), _a = iterable_7_1.done, !_a; _d = true) {
          _c = iterable_7_1.value;
          _d = false;
          const { flags, data } = _c;
          if (endStreamFlag2 !== void 0 && (flags & endStreamFlag2) === endStreamFlag2) {
            if (endSerialization === null) {
              throw new ConnectError("unexpected end flag", Code.InvalidArgument);
            }
            continue;
          }
          yield yield __await(serialization.parse(data));
        }
      } catch (e_7_1) {
        e_7 = { error: e_7_1 };
      } finally {
        try {
          if (!_d && !_a && (_b = iterable_7.return)) yield __await(_b.call(iterable_7));
        } finally {
          if (e_7) throw e_7.error;
        }
      }
    });
  };
}
function transformCompressEnvelope(compression, compressMinBytes) {
  return function(iterable) {
    return __asyncGenerator(this, arguments, function* () {
      var _a, e_8, _b, _c;
      try {
        for (var _d = true, iterable_8 = __asyncValues(iterable), iterable_8_1; iterable_8_1 = yield __await(iterable_8.next()), _a = iterable_8_1.done, !_a; _d = true) {
          _c = iterable_8_1.value;
          _d = false;
          const env = _c;
          yield yield __await(yield __await(envelopeCompress(env, compression, compressMinBytes)));
        }
      } catch (e_8_1) {
        e_8 = { error: e_8_1 };
      } finally {
        try {
          if (!_d && !_a && (_b = iterable_8.return)) yield __await(_b.call(iterable_8));
        } finally {
          if (e_8) throw e_8.error;
        }
      }
    });
  };
}
function transformDecompressEnvelope(compression, readMaxBytes) {
  return function(iterable) {
    return __asyncGenerator(this, arguments, function* () {
      var _a, e_9, _b, _c;
      try {
        for (var _d = true, iterable_9 = __asyncValues(iterable), iterable_9_1; iterable_9_1 = yield __await(iterable_9.next()), _a = iterable_9_1.done, !_a; _d = true) {
          _c = iterable_9_1.value;
          _d = false;
          const env = _c;
          yield yield __await(yield __await(envelopeDecompress(env, compression, readMaxBytes)));
        }
      } catch (e_9_1) {
        e_9 = { error: e_9_1 };
      } finally {
        try {
          if (!_d && !_a && (_b = iterable_9.return)) yield __await(_b.call(iterable_9));
        } finally {
          if (e_9) throw e_9.error;
        }
      }
    });
  };
}
function transformJoinEnvelopes() {
  return function(iterable) {
    return __asyncGenerator(this, arguments, function* () {
      var _a, e_10, _b, _c;
      try {
        for (var _d = true, iterable_10 = __asyncValues(iterable), iterable_10_1; iterable_10_1 = yield __await(iterable_10.next()), _a = iterable_10_1.done, !_a; _d = true) {
          _c = iterable_10_1.value;
          _d = false;
          const { flags, data } = _c;
          yield yield __await(encodeEnvelope(flags, data));
        }
      } catch (e_10_1) {
        e_10 = { error: e_10_1 };
      } finally {
        try {
          if (!_d && !_a && (_b = iterable_10.return)) yield __await(_b.call(iterable_10));
        } finally {
          if (e_10) throw e_10.error;
        }
      }
    });
  };
}
function transformSplitEnvelope(readMaxBytes) {
  return function(iterable) {
    return __asyncGenerator(this, arguments, function* () {
      var _a, e_11, _b, _c;
      const buffer = createEnvelopeDecoder(readMaxBytes);
      try {
        for (var _d = true, iterable_11 = __asyncValues(iterable), iterable_11_1; iterable_11_1 = yield __await(iterable_11.next()), _a = iterable_11_1.done, !_a; _d = true) {
          _c = iterable_11_1.value;
          _d = false;
          const chunk = _c;
          for (const env of buffer.decode(chunk)) {
            yield yield __await(env);
          }
        }
      } catch (e_11_1) {
        e_11 = { error: e_11_1 };
      } finally {
        try {
          if (!_d && !_a && (_b = iterable_11.return)) yield __await(_b.call(iterable_11));
        } finally {
          if (e_11) throw e_11.error;
        }
      }
      if (buffer.byteLength > 0) {
        throw new ConnectError("protocol error: incomplete envelope", Code.Internal);
      }
    });
  };
}
async function readAllBytes(iterable, readMaxBytes, lengthHint) {
  var _a, e_12, _b, _c, _d, e_13, _e, _f;
  const [ok, hint] = parseLengthHint(lengthHint);
  if (ok) {
    if (hint > readMaxBytes) {
      assertReadMaxBytes(readMaxBytes, hint, true);
    }
    const buffer = new Uint8Array(hint);
    let offset2 = 0;
    try {
      for (var _g = true, iterable_12 = __asyncValues(iterable), iterable_12_1; iterable_12_1 = await iterable_12.next(), _a = iterable_12_1.done, !_a; _g = true) {
        _c = iterable_12_1.value;
        _g = false;
        const chunk = _c;
        if (offset2 + chunk.byteLength > hint) {
          throw new ConnectError(`protocol error: promised ${hint} bytes, received ${offset2 + chunk.byteLength}`, Code.InvalidArgument);
        }
        buffer.set(chunk, offset2);
        offset2 += chunk.byteLength;
      }
    } catch (e_12_1) {
      e_12 = { error: e_12_1 };
    } finally {
      try {
        if (!_g && !_a && (_b = iterable_12.return)) await _b.call(iterable_12);
      } finally {
        if (e_12) throw e_12.error;
      }
    }
    if (offset2 < hint) {
      throw new ConnectError(`protocol error: promised ${hint} bytes, received ${offset2}`, Code.InvalidArgument);
    }
    return buffer;
  }
  const chunks = [];
  let count = 0;
  try {
    for (var _h = true, iterable_13 = __asyncValues(iterable), iterable_13_1; iterable_13_1 = await iterable_13.next(), _d = iterable_13_1.done, !_d; _h = true) {
      _f = iterable_13_1.value;
      _h = false;
      const chunk = _f;
      count += chunk.byteLength;
      assertReadMaxBytes(readMaxBytes, count);
      chunks.push(chunk);
    }
  } catch (e_13_1) {
    e_13 = { error: e_13_1 };
  } finally {
    try {
      if (!_h && !_d && (_e = iterable_13.return)) await _e.call(iterable_13);
    } finally {
      if (e_13) throw e_13.error;
    }
  }
  const all = new Uint8Array(count);
  let offset = 0;
  for (let chunk = chunks.shift(); chunk; chunk = chunks.shift()) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return all;
}
function parseLengthHint(lengthHint) {
  if (lengthHint === void 0 || lengthHint === null) {
    return [false, 0];
  }
  const n = typeof lengthHint == "string" ? parseInt(lengthHint, 10) : lengthHint;
  if (!Number.isSafeInteger(n) || n < 0) {
    return [false, n];
  }
  return [true, n];
}
function makeIterableAbortable(iterable) {
  const innerCandidate = iterable[Symbol.asyncIterator]();
  if (innerCandidate.throw === void 0) {
    throw new Error("AsyncIterable does not implement throw");
  }
  const inner = innerCandidate;
  let aborted;
  let resultPromise;
  let it = {
    next() {
      resultPromise = inner.next().finally(() => {
        resultPromise = void 0;
      });
      return resultPromise;
    },
    throw(e) {
      return inner.throw(e);
    }
  };
  if (innerCandidate.return !== void 0) {
    it = Object.assign(Object.assign({}, it), { return(value) {
      return inner.return(value);
    } });
  }
  let used = false;
  return {
    abort(reason) {
      if (aborted) {
        return aborted.state;
      }
      const f = () => {
        return inner.throw(reason).then((r) => r.done === true ? "completed" : "caught", () => "rethrown");
      };
      if (resultPromise) {
        aborted = { reason, state: resultPromise.then(f, f) };
        return aborted.state;
      }
      aborted = { reason, state: f() };
      return aborted.state;
    },
    [Symbol.asyncIterator]() {
      if (used) {
        throw new Error("AsyncIterable cannot be re-used");
      }
      used = true;
      return it;
    }
  };
}
function createAsyncIterable(items) {
  return __asyncGenerator(this, arguments, function* createAsyncIterable_1() {
    yield __await(yield* __asyncDelegator(__asyncValues(items)));
  });
}

// node_modules/@connectrpc/connect/dist/esm/promise-client.js
var __asyncValues2 = function(o) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var m = o[Symbol.asyncIterator], i;
  return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function() {
    return this;
  }, i);
  function verb(n) {
    i[n] = o[n] && function(v) {
      return new Promise(function(resolve, reject) {
        v = o[n](v), settle(resolve, reject, v.done, v.value);
      });
    };
  }
  function settle(resolve, reject, d, v) {
    Promise.resolve(v).then(function(v2) {
      resolve({ value: v2, done: d });
    }, reject);
  }
};
var __await2 = function(v) {
  return this instanceof __await2 ? (this.v = v, this) : new __await2(v);
};
var __asyncDelegator2 = function(o) {
  var i, p;
  return i = {}, verb("next"), verb("throw", function(e) {
    throw e;
  }), verb("return"), i[Symbol.iterator] = function() {
    return this;
  }, i;
  function verb(n, f) {
    i[n] = o[n] ? function(v) {
      return (p = !p) ? { value: __await2(o[n](v)), done: false } : f ? f(v) : v;
    } : f;
  }
};
var __asyncGenerator2 = function(thisArg, _arguments, generator) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var g = generator.apply(thisArg, _arguments || []), i, q = [];
  return i = Object.create((typeof AsyncIterator === "function" ? AsyncIterator : Object).prototype), verb("next"), verb("throw"), verb("return", awaitReturn), i[Symbol.asyncIterator] = function() {
    return this;
  }, i;
  function awaitReturn(f) {
    return function(v) {
      return Promise.resolve(v).then(f, reject);
    };
  }
  function verb(n, f) {
    if (g[n]) {
      i[n] = function(v) {
        return new Promise(function(a, b) {
          q.push([n, v, a, b]) > 1 || resume(n, v);
        });
      };
      if (f) i[n] = f(i[n]);
    }
  }
  function resume(n, v) {
    try {
      step(g[n](v));
    } catch (e) {
      settle(q[0][3], e);
    }
  }
  function step(r) {
    r.value instanceof __await2 ? Promise.resolve(r.value.v).then(fulfill, reject) : settle(q[0][2], r);
  }
  function fulfill(value) {
    resume("next", value);
  }
  function reject(value) {
    resume("throw", value);
  }
  function settle(f, v) {
    if (f(v), q.shift(), q.length) resume(q[0][0], q[0][1]);
  }
};
function createClient(service, transport) {
  return makeAnyClient(service, (method) => {
    switch (method.methodKind) {
      case "unary":
        return createUnaryFn(transport, method);
      case "server_streaming":
        return createServerStreamingFn(transport, method);
      case "client_streaming":
        return createClientStreamingFn(transport, method);
      case "bidi_streaming":
        return createBiDiStreamingFn(transport, method);
      default:
        return null;
    }
  });
}
function createUnaryFn(transport, method) {
  return async (input, options) => {
    var _a, _b;
    const response = await transport.unary(method, options === null || options === void 0 ? void 0 : options.signal, options === null || options === void 0 ? void 0 : options.timeoutMs, options === null || options === void 0 ? void 0 : options.headers, input, options === null || options === void 0 ? void 0 : options.contextValues);
    (_a = options === null || options === void 0 ? void 0 : options.onHeader) === null || _a === void 0 ? void 0 : _a.call(options, response.header);
    (_b = options === null || options === void 0 ? void 0 : options.onTrailer) === null || _b === void 0 ? void 0 : _b.call(options, response.trailer);
    return response.message;
  };
}
function createServerStreamingFn(transport, method) {
  return (input, options) => handleStreamResponse(transport.stream(method, options === null || options === void 0 ? void 0 : options.signal, options === null || options === void 0 ? void 0 : options.timeoutMs, options === null || options === void 0 ? void 0 : options.headers, createAsyncIterable([input]), options === null || options === void 0 ? void 0 : options.contextValues), options);
}
function createClientStreamingFn(transport, method) {
  return async (request, options) => {
    var _a, e_1, _b, _c;
    var _d, _e;
    const response = await transport.stream(method, options === null || options === void 0 ? void 0 : options.signal, options === null || options === void 0 ? void 0 : options.timeoutMs, options === null || options === void 0 ? void 0 : options.headers, request, options === null || options === void 0 ? void 0 : options.contextValues);
    (_d = options === null || options === void 0 ? void 0 : options.onHeader) === null || _d === void 0 ? void 0 : _d.call(options, response.header);
    let singleMessage;
    let count = 0;
    try {
      for (var _f = true, _g = __asyncValues2(response.message), _h; _h = await _g.next(), _a = _h.done, !_a; _f = true) {
        _c = _h.value;
        _f = false;
        const message = _c;
        singleMessage = message;
        count++;
      }
    } catch (e_1_1) {
      e_1 = { error: e_1_1 };
    } finally {
      try {
        if (!_f && !_a && (_b = _g.return)) await _b.call(_g);
      } finally {
        if (e_1) throw e_1.error;
      }
    }
    if (!singleMessage) {
      throw new ConnectError("protocol error: missing response message", Code.Unimplemented);
    }
    if (count > 1) {
      throw new ConnectError("protocol error: received extra messages for client streaming method", Code.Unimplemented);
    }
    (_e = options === null || options === void 0 ? void 0 : options.onTrailer) === null || _e === void 0 ? void 0 : _e.call(options, response.trailer);
    return singleMessage;
  };
}
function createBiDiStreamingFn(transport, method) {
  return (request, options) => handleStreamResponse(transport.stream(method, options === null || options === void 0 ? void 0 : options.signal, options === null || options === void 0 ? void 0 : options.timeoutMs, options === null || options === void 0 ? void 0 : options.headers, request, options === null || options === void 0 ? void 0 : options.contextValues), options);
}
function handleStreamResponse(stream2, options) {
  return (function() {
    return __asyncGenerator2(this, arguments, function* () {
      var _a, _b;
      const response = yield __await2(stream2);
      (_a = options === null || options === void 0 ? void 0 : options.onHeader) === null || _a === void 0 ? void 0 : _a.call(options, response.header);
      yield __await2(yield* __asyncDelegator2(__asyncValues2(response.message)));
      (_b = options === null || options === void 0 ? void 0 : options.onTrailer) === null || _b === void 0 ? void 0 : _b.call(options, response.trailer);
    });
  })();
}

// node_modules/@connectrpc/connect/dist/esm/protocol/signals.js
function createLinkedAbortController(...signals) {
  const controller = new AbortController();
  const sa = signals.filter((s) => s !== void 0).concat(controller.signal);
  for (const signal of sa) {
    if (signal.aborted) {
      onAbort.apply(signal);
      break;
    }
    signal.addEventListener("abort", onAbort);
  }
  function onAbort() {
    if (!controller.signal.aborted) {
      controller.abort(getAbortSignalReason(this));
    }
    for (const signal of sa) {
      signal.removeEventListener("abort", onAbort);
    }
  }
  return controller;
}
function resolveTimeoutMs(timeoutMs, defaultTimeoutMs) {
  if (timeoutMs === void 0) {
    return defaultTimeoutMs;
  }
  return timeoutMs <= 0 ? void 0 : timeoutMs;
}
function createDeadlineSignal(timeoutMs) {
  const controller = new AbortController();
  const listener = () => {
    controller.abort(new ConnectError("the operation timed out", Code.DeadlineExceeded));
  };
  const maxTimerMs = 2147483647;
  let timeoutId;
  if (timeoutMs !== void 0 && timeoutMs <= maxTimerMs) {
    if (timeoutMs <= 0) {
      listener();
    } else {
      timeoutId = setTimeout(listener, timeoutMs);
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timeoutId)
  };
}
function getAbortSignalReason(signal) {
  if (!signal.aborted) {
    return void 0;
  }
  if (signal.reason !== void 0) {
    return signal.reason;
  }
  const e = new Error("This operation was aborted");
  e.name = "AbortError";
  return e;
}
function raceSignal(promise, signal, onAbort) {
  return new Promise((resolve, reject) => {
    const listener = () => resolve(onAbort());
    if (signal.aborted) {
      listener();
    } else {
      signal.addEventListener("abort", listener);
    }
    promise.finally(() => signal.removeEventListener("abort", listener)).then(resolve, reject);
  });
}

// node_modules/@connectrpc/connect/dist/esm/context-values.js
function createContextValues() {
  return {
    get(key) {
      return key.id in this ? this[key.id] : key.defaultValue;
    },
    set(key, value) {
      this[key.id] = value;
      return this;
    },
    delete(key) {
      delete this[key.id];
      return this;
    }
  };
}

// node_modules/@connectrpc/connect/dist/esm/protocol-grpc/headers.js
var headerEncoding = "Grpc-Encoding";
var headerAcceptEncoding = "Grpc-Accept-Encoding";
var headerTimeout = "Grpc-Timeout";
var headerGrpcStatus = "Grpc-Status";
var headerGrpcMessage = "Grpc-Message";
var headerGrpcDetails = "Grpc-Status-Details-Bin";

// node_modules/@bufbuild/protobuf/dist/esm/codegenv2/service.js
function serviceDesc(file, path2, ...paths) {
  if (paths.length > 0) {
    throw new Error();
  }
  return file.services[path2];
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/headers.js
var headerContentType = "Content-Type";
var headerUnaryContentLength = "Content-Length";
var headerUnaryEncoding = "Content-Encoding";
var headerStreamEncoding = "Connect-Content-Encoding";
var headerUnaryAcceptEncoding = "Accept-Encoding";
var headerStreamAcceptEncoding = "Connect-Accept-Encoding";
var headerTimeout2 = "Connect-Timeout-Ms";
var headerProtocolVersion = "Connect-Protocol-Version";
var headerDate = "Date";
var headerHost = "Host";
var headerTrailer = "Trailer";
var headerUserAgent = "User-Agent";
var headerUnaryTrailerPrefix = "Trailer-";

// node_modules/@connectrpc/connect/dist/esm/protocol/protocol-headers.js
var protocolHeaders = new Set([
  // HTTP headers.
  headerContentType,
  headerUnaryContentLength,
  headerUnaryEncoding,
  headerHost,
  headerUserAgent,
  headerTrailer,
  headerDate,
  // Connect headers.
  headerUnaryAcceptEncoding,
  headerUnaryTrailerPrefix,
  headerStreamEncoding,
  headerStreamAcceptEncoding,
  headerTimeout2,
  headerProtocolVersion,
  // gRPC headers.
  headerEncoding,
  headerAcceptEncoding,
  headerTimeout,
  headerGrpcStatus,
  headerGrpcMessage,
  headerGrpcDetails
].map((name) => name.toLowerCase()));
function mergeNonProtocolHeaders(into, from) {
  from.forEach((value, key) => {
    if (!protocolHeaders.has(key.toLowerCase())) {
      into.append(key, value);
    }
  });
}

// node_modules/@connectrpc/connect/dist/esm/protocol/create-method-url.js
function createMethodUrl(baseUrl, method) {
  return baseUrl.toString().replace(/\/?$/, `/${method.parent.typeName}/${method.name}`);
}

// node_modules/@connectrpc/connect/dist/esm/protocol/normalize.js
function normalize(desc, message) {
  return create(desc, message);
}
function normalizeIterable(desc, input) {
  function transform(result) {
    if (result.done === true) {
      return result;
    }
    return {
      done: result.done,
      value: normalize(desc, result.value)
    };
  }
  return {
    [Symbol.asyncIterator]() {
      const it = input[Symbol.asyncIterator]();
      const res = {
        next: () => it.next().then(transform)
      };
      if (it.throw !== void 0) {
        res.throw = (e) => it.throw(e).then(transform);
      }
      if (it.return !== void 0) {
        res.return = (v) => it.return(v).then(transform);
      }
      return res;
    }
  };
}

// node_modules/@connectrpc/connect/dist/esm/interceptor.js
function applyInterceptors(next, interceptors) {
  if (!interceptors) {
    return next;
  }
  for (const i of interceptors.concat().reverse()) {
    next = i(next);
  }
  return next;
}

// node_modules/@connectrpc/connect/dist/esm/protocol/serialization.js
function getJsonOptions(options) {
  var _a;
  const o = Object.assign({}, options);
  (_a = o.ignoreUnknownFields) !== null && _a !== void 0 ? _a : o.ignoreUnknownFields = true;
  return o;
}
function createMethodSerializationLookup(method, binaryOptions, jsonOptions, limitOptions) {
  const inputBinary = limitSerialization(createBinarySerialization(method.input, binaryOptions), limitOptions);
  const inputJson = limitSerialization(createJsonSerialization(method.input, jsonOptions), limitOptions);
  const outputBinary = limitSerialization(createBinarySerialization(method.output, binaryOptions), limitOptions);
  const outputJson = limitSerialization(createJsonSerialization(method.output, jsonOptions), limitOptions);
  return {
    getI(useBinaryFormat) {
      return useBinaryFormat ? inputBinary : inputJson;
    },
    getO(useBinaryFormat) {
      return useBinaryFormat ? outputBinary : outputJson;
    }
  };
}
function createClientMethodSerializers(method, useBinaryFormat, jsonOptions, binaryOptions) {
  const input = useBinaryFormat ? createBinarySerialization(method.input, binaryOptions) : createJsonSerialization(method.input, jsonOptions);
  const output = useBinaryFormat ? createBinarySerialization(method.output, binaryOptions) : createJsonSerialization(method.output, jsonOptions);
  return { parse: output.parse, serialize: input.serialize };
}
function limitSerialization(serialization, limitOptions) {
  return {
    serialize(data) {
      const bytes = serialization.serialize(data);
      assertWriteMaxBytes(limitOptions.writeMaxBytes, bytes.byteLength);
      return bytes;
    },
    parse(data) {
      assertReadMaxBytes(limitOptions.readMaxBytes, data.byteLength, true);
      return serialization.parse(data);
    }
  };
}
function createBinarySerialization(desc, options) {
  return {
    parse(data) {
      try {
        return fromBinary(desc, data, options);
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        throw new ConnectError(`parse binary: ${m}`, Code.Internal);
      }
    },
    serialize(data) {
      try {
        return toBinary(desc, data, options);
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        throw new ConnectError(`serialize binary: ${m}`, Code.Internal);
      }
    }
  };
}
function createJsonSerialization(desc, options) {
  var _a, _b;
  const textEncoder = (_a = options === null || options === void 0 ? void 0 : options.textEncoder) !== null && _a !== void 0 ? _a : new TextEncoder();
  const textDecoder = (_b = options === null || options === void 0 ? void 0 : options.textDecoder) !== null && _b !== void 0 ? _b : new TextDecoder();
  const o = getJsonOptions(options);
  return {
    parse(data) {
      try {
        const json2 = textDecoder.decode(data);
        return fromJsonString(desc, json2, o);
      } catch (e) {
        throw ConnectError.from(e, Code.InvalidArgument);
      }
    },
    serialize(data) {
      try {
        const json2 = toJsonString(desc, data, o);
        return textEncoder.encode(json2);
      } catch (e) {
        throw ConnectError.from(e, Code.Internal);
      }
    }
  };
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/content-type.js
var contentTypeRegExp = /^application\/(connect\+)?(?:(json)(?:; ?charset=utf-?8)?|(proto))$/i;
var contentTypeUnaryProto = "application/proto";
var contentTypeUnaryJson = "application/json";
var contentTypeStreamProto = "application/connect+proto";
var contentTypeStreamJson = "application/connect+json";
function parseContentType(contentType) {
  const match = contentType === null || contentType === void 0 ? void 0 : contentType.match(contentTypeRegExp);
  if (!match) {
    return void 0;
  }
  const stream2 = !!match[1];
  const binary = !!match[3];
  return { stream: stream2, binary };
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/error-json.js
var __rest = function(s, e) {
  var t = {};
  for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p) && e.indexOf(p) < 0)
    t[p] = s[p];
  if (s != null && typeof Object.getOwnPropertySymbols === "function")
    for (var i = 0, p = Object.getOwnPropertySymbols(s); i < p.length; i++) {
      if (e.indexOf(p[i]) < 0 && Object.prototype.propertyIsEnumerable.call(s, p[i]))
        t[p[i]] = s[p[i]];
    }
  return t;
};
function errorFromJson(jsonValue, metadata, fallback) {
  var _a;
  if (metadata) {
    new Headers(metadata).forEach((value, key) => fallback.metadata.append(key, value));
  }
  if (typeof jsonValue !== "object" || jsonValue == null || Array.isArray(jsonValue)) {
    throw fallback;
  }
  let code = fallback.code;
  if ("code" in jsonValue && typeof jsonValue.code === "string") {
    code = (_a = codeFromString(jsonValue.code)) !== null && _a !== void 0 ? _a : code;
  }
  const message = jsonValue.message;
  if (message != null && typeof message !== "string") {
    throw fallback;
  }
  const error = new ConnectError(message !== null && message !== void 0 ? message : "", code, metadata);
  error.isWireError = true;
  if ("details" in jsonValue && Array.isArray(jsonValue.details)) {
    for (const detail of jsonValue.details) {
      if (detail === null || typeof detail != "object" || Array.isArray(detail) || typeof detail.type != "string" || typeof detail.value != "string") {
        throw fallback;
      }
      try {
        error.details.push({
          type: detail.type,
          value: base64Decode(detail.value),
          debug: detail.debug
        });
      } catch (e) {
        throw fallback;
      }
    }
  }
  return error;
}
function errorFromJsonBytes(bytes, metadata, fallback) {
  let jsonValue;
  try {
    jsonValue = JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {
    throw fallback;
  }
  return errorFromJson(jsonValue, metadata, fallback);
}
function errorToJson(error, jsonWriteOptions) {
  const o = {
    code: codeToString(error.code)
  };
  if (error.rawMessage.length > 0) {
    o.message = error.rawMessage;
  }
  if (error.details.length > 0) {
    o.details = error.details.map((detail) => {
      if ("desc" in detail) {
        const msg = create(detail.desc, detail.value);
        const i = {
          type: detail.desc.typeName,
          value: toBinary(detail.desc, msg)
        };
        try {
          i.debug = toJson(detail.desc, msg, jsonWriteOptions);
        } catch (e) {
        }
        return i;
      }
      return detail;
    }).map((_a) => {
      var { value } = _a, rest = __rest(_a, ["value"]);
      return Object.assign(Object.assign({}, rest), { value: base64Encode(value, "std_raw") });
    });
  }
  return o;
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/end-stream.js
var endStreamFlag = 2;
function endStreamFromJson(data) {
  const parseErr = new ConnectError("invalid end stream", Code.Unknown);
  let jsonValue;
  try {
    jsonValue = JSON.parse(typeof data == "string" ? data : new TextDecoder().decode(data));
  } catch (e) {
    throw parseErr;
  }
  if (typeof jsonValue != "object" || jsonValue == null || Array.isArray(jsonValue)) {
    throw parseErr;
  }
  const metadata = new Headers();
  if ("metadata" in jsonValue) {
    if (typeof jsonValue.metadata != "object" || jsonValue.metadata == null || Array.isArray(jsonValue.metadata)) {
      throw parseErr;
    }
    for (const [key, values] of Object.entries(jsonValue.metadata)) {
      if (!Array.isArray(values) || values.some((value) => typeof value != "string")) {
        throw parseErr;
      }
      for (const value of values) {
        metadata.append(key, value);
      }
    }
  }
  const error = "error" in jsonValue && jsonValue.error != null ? errorFromJson(jsonValue.error, metadata, parseErr) : void 0;
  return { metadata, error };
}
function endStreamToJson(metadata, error, jsonWriteOptions) {
  const es = {};
  if (error !== void 0) {
    es.error = errorToJson(error, jsonWriteOptions);
    if (!error.isWireError) {
      mergeNonProtocolHeaders(metadata, error.metadata);
    }
  }
  let hasMetadata = false;
  const md = {};
  metadata.forEach((value, key) => {
    hasMetadata = true;
    md[key] = [value];
  });
  if (hasMetadata) {
    es.metadata = md;
  }
  return es;
}
function createEndStreamSerialization(options) {
  const textEncoder = new TextEncoder();
  return {
    serialize(data) {
      try {
        const jsonObject = endStreamToJson(data.metadata, data.error, options);
        const jsonString = JSON.stringify(jsonObject);
        return textEncoder.encode(jsonString);
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        throw new ConnectError(`failed to serialize EndStreamResponse: ${m}`, Code.Internal);
      }
    },
    parse(data) {
      try {
        return endStreamFromJson(data);
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        throw new ConnectError(`failed to parse EndStreamResponse: ${m}`, Code.InvalidArgument);
      }
    }
  };
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/http-status.js
function codeFromHttpStatus(httpStatus) {
  switch (httpStatus) {
    case 400:
      return Code.Internal;
    case 401:
      return Code.Unauthenticated;
    case 403:
      return Code.PermissionDenied;
    case 404:
      return Code.Unimplemented;
    case 429:
      return Code.Unavailable;
    case 502:
      return Code.Unavailable;
    case 503:
      return Code.Unavailable;
    case 504:
      return Code.Unavailable;
    default:
      return Code.Unknown;
  }
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/trailer-mux.js
function trailerDemux(header) {
  const h = new Headers(), t = new Headers();
  header.forEach((value, key) => {
    if (key.toLowerCase().startsWith("trailer-")) {
      t.append(key.substring(8), value);
    } else {
      h.append(key, value);
    }
  });
  return [h, t];
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/version.js
var protocolVersion = "1";

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/request-header.js
function requestHeader(methodKind, useBinaryFormat, timeoutMs, userProvidedHeaders, setUserAgent) {
  const result = new Headers(userProvidedHeaders !== null && userProvidedHeaders !== void 0 ? userProvidedHeaders : {});
  if (timeoutMs !== void 0) {
    result.set(headerTimeout2, `${timeoutMs}`);
  }
  result.set(headerContentType, methodKind == "unary" ? useBinaryFormat ? contentTypeUnaryProto : contentTypeUnaryJson : useBinaryFormat ? contentTypeStreamProto : contentTypeStreamJson);
  result.set(headerProtocolVersion, protocolVersion);
  if (!result.has(headerUserAgent) && setUserAgent) {
    result.set(headerUserAgent, "connect-es/2.4.2");
  }
  return result;
}
function requestHeaderWithCompression(methodKind, useBinaryFormat, timeoutMs, userProvidedHeaders, acceptCompression, sendCompression, setUserAgent) {
  const result = requestHeader(methodKind, useBinaryFormat, timeoutMs, userProvidedHeaders, setUserAgent);
  if (sendCompression != null) {
    const name = methodKind == "unary" ? headerUnaryEncoding : headerStreamEncoding;
    result.set(name, sendCompression.name);
  }
  if (acceptCompression.length > 0) {
    const name = methodKind == "unary" ? headerUnaryAcceptEncoding : headerStreamAcceptEncoding;
    result.set(name, acceptCompression.map((c) => c.name).join(","));
  }
  return result;
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/validate-response.js
function validateResponse(methodKind, useBinaryFormat, status, headers) {
  const mimeType = headers.get(headerContentType);
  const parsedType = parseContentType(mimeType);
  if (status !== 200) {
    const errorFromStatus = new ConnectError(`HTTP ${status}`, codeFromHttpStatus(status), headers);
    if (methodKind == "unary" && parsedType && !parsedType.binary) {
      return { isUnaryError: true, unaryError: errorFromStatus };
    }
    throw errorFromStatus;
  }
  const allowedContentType = {
    binary: useBinaryFormat,
    stream: methodKind !== "unary"
  };
  if ((parsedType === null || parsedType === void 0 ? void 0 : parsedType.binary) !== allowedContentType.binary || parsedType.stream !== allowedContentType.stream) {
    throw new ConnectError(`unsupported content type ${mimeType}`, parsedType === void 0 ? Code.Unknown : Code.Internal, headers);
  }
  return { isUnaryError: false };
}
function validateResponseWithCompression(methodKind, acceptCompression, useBinaryFormat, status, headers) {
  let compression;
  const encoding = headers.get(methodKind == "unary" ? headerUnaryEncoding : headerStreamEncoding);
  if (encoding != null && encoding.toLowerCase() !== "identity") {
    compression = acceptCompression.find((c) => c.name === encoding);
    if (!compression) {
      throw new ConnectError(`unsupported response encoding "${encoding}"`, Code.Internal, headers);
    }
  }
  return Object.assign({ compression }, validateResponse(methodKind, useBinaryFormat, status, headers));
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/get-request.js
var contentTypePrefix = "application/";
function encodeMessageForUrl(message, useBase64) {
  if (useBase64) {
    return base64Encode(message, "url");
  }
  return encodeURIComponent(new TextDecoder().decode(message));
}
function transformConnectPostToGetRequest(request, message, useBase64) {
  let query = `?connect=v${protocolVersion}`;
  let compressionQuery = "";
  const compression = request.header.get(headerUnaryEncoding);
  if (compression !== null && compression !== "identity") {
    compressionQuery = "&compression=" + encodeURIComponent(compression);
    useBase64 = true;
  }
  if (useBase64) {
    query += "&base64=1";
  }
  query += compressionQuery;
  const contentType = request.header.get(headerContentType);
  if ((contentType === null || contentType === void 0 ? void 0 : contentType.indexOf(contentTypePrefix)) === 0) {
    query += "&encoding=" + encodeURIComponent(contentType.slice(contentTypePrefix.length));
  }
  query += "&message=" + encodeMessageForUrl(message, useBase64);
  const url2 = request.url + query;
  const header = new Headers(request.header);
  for (const h of [
    headerProtocolVersion,
    headerContentType,
    headerUnaryContentLength,
    headerUnaryEncoding,
    headerUnaryAcceptEncoding
  ]) {
    header.delete(h);
  }
  return Object.assign(Object.assign({}, request), {
    requestMethod: "GET",
    url: url2,
    header
  });
}

// node_modules/@connectrpc/connect/dist/esm/protocol/run-call.js
function runUnaryCall(opt) {
  const next = applyInterceptors(opt.next, opt.interceptors);
  const [signal, abort, done] = setupSignal(opt);
  const req = Object.assign(Object.assign({}, opt.req), { message: normalize(opt.req.method.input, opt.req.message), signal });
  return next(req).then((res) => {
    done();
    return res;
  }, abort);
}
function runStreamingCall(opt) {
  const [signal, abort, done] = setupSignal(opt);
  let doneCalled = false;
  const aborted = new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
    } else {
      signal.addEventListener("abort", () => resolve());
    }
  });
  void aborted.then(() => {
    var _a, _b;
    const it = opt.req.message[Symbol.asyncIterator]();
    if (!doneCalled) {
      const error = ConnectError.from(getAbortSignalReason(signal), Code.Canceled);
      (_a = it.throw) === null || _a === void 0 ? void 0 : _a.call(it, error).catch(() => {
      });
    }
    (_b = it.return) === null || _b === void 0 ? void 0 : _b.call(it).catch(() => {
    });
  });
  const next = applyInterceptors(async (req2) => {
    const res = await opt.next(req2);
    const it = res.message[Symbol.asyncIterator]();
    void aborted.then(() => {
      var _a;
      return (_a = it.return) === null || _a === void 0 ? void 0 : _a.call(it).catch(() => {
      });
    });
    return Object.assign(Object.assign({}, res), {
      // This stream sits between the interceptors and the transport. Once
      // the call ends, it ends every read with the call's outcome. It races
      // each read against the signal, so it doesn't rely on the transport
      // honoring the signal.
      message: {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            const result = signal.aborted ? void 0 : await raceSignal(it.next(), signal, () => void 0);
            if (result !== void 0) {
              return result;
            }
            return doneCalled ? { done: true, value: void 0 } : abort(getAbortSignalReason(signal));
          }
        })
      }
    });
  }, opt.interceptors);
  const req = Object.assign(Object.assign({}, opt.req), { message: normalizeIterable(opt.req.method.input, opt.req.message), signal });
  return next(req).then((res) => {
    const it = res.message[Symbol.asyncIterator]();
    const drained = aborted.then(async () => {
      try {
        while ((await it.next()).done !== true) {
        }
      } catch (_a) {
      }
    });
    return Object.assign(Object.assign({}, res), { message: {
      [Symbol.asyncIterator]: () => ({
        async next() {
          if (signal.aborted) {
            await drained;
            return doneCalled ? { done: true, value: void 0 } : abort(getAbortSignalReason(signal));
          }
          try {
            const result = await it.next();
            if (result.done === true) {
              doneCalled = true;
              done();
            }
            return result;
          } catch (e) {
            return abort(e);
          }
        },
        async return(value) {
          if (!signal.aborted) {
            doneCalled = true;
            done();
          }
          await drained;
          return { done: true, value };
        },
        async throw(reason) {
          if (doneCalled) {
            throw ConnectError.from(reason);
          }
          try {
            return await abort(reason);
          } finally {
            await drained;
          }
        }
      })
    } });
  }, abort);
}
function setupSignal(opt) {
  const { signal, cleanup } = createDeadlineSignal(opt.timeoutMs);
  const controller = createLinkedAbortController(opt.signal, signal);
  return [
    controller.signal,
    function abort(reason) {
      const e = controller.signal.aborted ? ConnectError.from(getAbortSignalReason(controller.signal), Code.Canceled) : ConnectError.from(reason);
      controller.abort(e);
      cleanup();
      return Promise.reject(e);
    },
    function done() {
      cleanup();
      controller.abort();
    }
  ];
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect/transport.js
var __asyncValues3 = function(o) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var m = o[Symbol.asyncIterator], i;
  return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function() {
    return this;
  }, i);
  function verb(n) {
    i[n] = o[n] && function(v) {
      return new Promise(function(resolve, reject) {
        v = o[n](v), settle(resolve, reject, v.done, v.value);
      });
    };
  }
  function settle(resolve, reject, d, v) {
    Promise.resolve(v).then(function(v2) {
      resolve({ value: v2, done: d });
    }, reject);
  }
};
var __await3 = function(v) {
  return this instanceof __await3 ? (this.v = v, this) : new __await3(v);
};
var __asyncGenerator3 = function(thisArg, _arguments, generator) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var g = generator.apply(thisArg, _arguments || []), i, q = [];
  return i = Object.create((typeof AsyncIterator === "function" ? AsyncIterator : Object).prototype), verb("next"), verb("throw"), verb("return", awaitReturn), i[Symbol.asyncIterator] = function() {
    return this;
  }, i;
  function awaitReturn(f) {
    return function(v) {
      return Promise.resolve(v).then(f, reject);
    };
  }
  function verb(n, f) {
    if (g[n]) {
      i[n] = function(v) {
        return new Promise(function(a, b) {
          q.push([n, v, a, b]) > 1 || resume(n, v);
        });
      };
      if (f) i[n] = f(i[n]);
    }
  }
  function resume(n, v) {
    try {
      step(g[n](v));
    } catch (e) {
      settle(q[0][3], e);
    }
  }
  function step(r) {
    r.value instanceof __await3 ? Promise.resolve(r.value.v).then(fulfill, reject) : settle(q[0][2], r);
  }
  function fulfill(value) {
    resume("next", value);
  }
  function reject(value) {
    resume("throw", value);
  }
  function settle(f, v) {
    if (f(v), q.shift(), q.length) resume(q[0][0], q[0][1]);
  }
};
function createTransport(opt) {
  return {
    async unary(method, signal, timeoutMs, header, message, contextValues) {
      const serialization = createMethodSerializationLookup(method, opt.binaryOptions, opt.jsonOptions, opt);
      timeoutMs = resolveTimeoutMs(timeoutMs, opt.defaultTimeoutMs);
      const deadline = timeoutMs === void 0 ? void 0 : new Date(Date.now() + timeoutMs);
      return await runUnaryCall({
        interceptors: opt.interceptors,
        signal,
        timeoutMs,
        req: {
          stream: false,
          service: method.parent,
          method,
          requestMethod: "POST",
          url: createMethodUrl(opt.baseUrl, method),
          header: requestHeaderWithCompression(method.methodKind, opt.useBinaryFormat, timeoutMs, header, opt.acceptCompression, opt.sendCompression, true),
          contextValues: contextValues !== null && contextValues !== void 0 ? contextValues : createContextValues(),
          message
        },
        next: async (req) => {
          let requestBody = serialization.getI(opt.useBinaryFormat).serialize(req.message);
          if (opt.sendCompression && requestBody.byteLength > opt.compressMinBytes) {
            requestBody = await opt.sendCompression.compress(requestBody);
            req.header.set(headerUnaryEncoding, opt.sendCompression.name);
          } else {
            req.header.delete(headerUnaryEncoding);
          }
          const useGet = opt.useHttpGet === true && method.idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS;
          let body;
          if (useGet) {
            req = transformConnectPostToGetRequest(req, requestBody, opt.useBinaryFormat);
          } else {
            body = createAsyncIterable([requestBody]);
          }
          const universalResponse = await opt.httpClient({
            url: req.url,
            method: req.requestMethod,
            header: req.header,
            signal: req.signal,
            deadline,
            body
          });
          const { compression, isUnaryError, unaryError } = validateResponseWithCompression(method.methodKind, opt.acceptCompression, opt.useBinaryFormat, universalResponse.status, universalResponse.header);
          const [header2, trailer] = trailerDemux(universalResponse.header);
          let responseBody = await pipeTo(universalResponse.body, sinkAllBytes(opt.readMaxBytes, universalResponse.header.get(headerUnaryContentLength)), { propagateDownStreamError: false });
          if (compression) {
            responseBody = await compression.decompress(responseBody, opt.readMaxBytes);
          }
          if (isUnaryError) {
            throw errorFromJsonBytes(responseBody, appendHeaders(header2, trailer), unaryError);
          }
          return {
            stream: false,
            service: method.parent,
            method,
            header: header2,
            message: serialization.getO(opt.useBinaryFormat).parse(responseBody),
            trailer
          };
        }
      });
    },
    async stream(method, signal, timeoutMs, header, input, contextValues) {
      const serialization = createMethodSerializationLookup(method, opt.binaryOptions, opt.jsonOptions, opt);
      const endStreamSerialization = createEndStreamSerialization(opt.jsonOptions);
      timeoutMs = resolveTimeoutMs(timeoutMs, opt.defaultTimeoutMs);
      const deadline = timeoutMs === void 0 ? void 0 : new Date(Date.now() + timeoutMs);
      return runStreamingCall({
        interceptors: opt.interceptors,
        signal,
        timeoutMs,
        req: {
          stream: true,
          service: method.parent,
          method,
          requestMethod: "POST",
          url: createMethodUrl(opt.baseUrl, method),
          header: requestHeaderWithCompression(method.methodKind, opt.useBinaryFormat, timeoutMs, header, opt.acceptCompression, opt.sendCompression, true),
          contextValues: contextValues !== null && contextValues !== void 0 ? contextValues : createContextValues(),
          message: input
        },
        next: async (req) => {
          const uRes = await opt.httpClient({
            url: req.url,
            method: "POST",
            header: req.header,
            signal: req.signal,
            deadline,
            body: pipe(req.message, transformSerializeEnvelope(serialization.getI(opt.useBinaryFormat)), transformCompressEnvelope(opt.sendCompression, opt.compressMinBytes), transformJoinEnvelopes(), { propagateDownStreamError: true })
          });
          const { compression } = validateResponseWithCompression(method.methodKind, opt.acceptCompression, opt.useBinaryFormat, uRes.status, uRes.header);
          const res = Object.assign(Object.assign({}, req), { header: uRes.header, trailer: new Headers(), message: pipe(uRes.body, transformSplitEnvelope(opt.readMaxBytes), transformDecompressEnvelope(compression !== null && compression !== void 0 ? compression : null, opt.readMaxBytes), transformParseEnvelope(serialization.getO(opt.useBinaryFormat), endStreamFlag, endStreamSerialization), function(iterable) {
            return __asyncGenerator3(this, arguments, function* () {
              var _a, e_1, _b, _c;
              let endStreamReceived = false;
              try {
                for (var _d = true, iterable_1 = __asyncValues3(iterable), iterable_1_1; iterable_1_1 = yield __await3(iterable_1.next()), _a = iterable_1_1.done, !_a; _d = true) {
                  _c = iterable_1_1.value;
                  _d = false;
                  const chunk = _c;
                  if (chunk.end) {
                    if (endStreamReceived) {
                      throw new ConnectError("protocol error: received extra EndStreamResponse", Code.InvalidArgument);
                    }
                    endStreamReceived = true;
                    if (chunk.value.error) {
                      const error = chunk.value.error;
                      uRes.header.forEach((value, key) => {
                        error.metadata.append(key, value);
                      });
                      throw error;
                    }
                    chunk.value.metadata.forEach((value, key) => res.trailer.set(key, value));
                    continue;
                  }
                  if (endStreamReceived) {
                    throw new ConnectError("protocol error: received extra message after EndStreamResponse", Code.InvalidArgument);
                  }
                  yield yield __await3(chunk.value);
                }
              } catch (e_1_1) {
                e_1 = { error: e_1_1 };
              } finally {
                try {
                  if (!_d && !_a && (_b = iterable_1.return)) yield __await3(_b.call(iterable_1));
                } finally {
                  if (e_1) throw e_1.error;
                }
              }
              if (!endStreamReceived) {
                throw new ConnectError("protocol error: missing EndStreamResponse", Code.Internal);
              }
            });
          }, { propagateDownStreamError: true }) });
          return res;
        }
      });
    }
  };
}

// node_modules/@connectrpc/connect-web/dist/esm/connect-fetch.js
var __await4 = function(v) {
  return this instanceof __await4 ? (this.v = v, this) : new __await4(v);
};
var __asyncGenerator4 = function(thisArg, _arguments, generator) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var g = generator.apply(thisArg, _arguments || []), i, q = [];
  return i = Object.create((typeof AsyncIterator === "function" ? AsyncIterator : Object).prototype), verb("next"), verb("throw"), verb("return", awaitReturn), i[Symbol.asyncIterator] = function() {
    return this;
  }, i;
  function awaitReturn(f) {
    return function(v) {
      return Promise.resolve(v).then(f, reject);
    };
  }
  function verb(n, f) {
    if (g[n]) {
      i[n] = function(v) {
        return new Promise(function(a, b) {
          q.push([n, v, a, b]) > 1 || resume(n, v);
        });
      };
      if (f) i[n] = f(i[n]);
    }
  }
  function resume(n, v) {
    try {
      step(g[n](v));
    } catch (e) {
      settle(q[0][3], e);
    }
  }
  function step(r) {
    r.value instanceof __await4 ? Promise.resolve(r.value.v).then(fulfill, reject) : settle(q[0][2], r);
  }
  function fulfill(value) {
    resume("next", value);
  }
  function reject(value) {
    resume("throw", value);
  }
  function settle(f, v) {
    if (f(v), q.shift(), q.length) resume(q[0][0], q[0][1]);
  }
};
var fetchOptions = {
  redirect: "error"
};
async function fetchUnary(options, method, signal, timeoutMs, header, message, contextValues) {
  var _a;
  const useBinaryFormat = (_a = options.useBinaryFormat) !== null && _a !== void 0 ? _a : false;
  const { serialize, parse: parse2 } = createClientMethodSerializers(method, useBinaryFormat, options.jsonOptions, options.binaryOptions);
  return await runUnaryCall({
    interceptors: options.interceptors,
    signal,
    timeoutMs,
    req: {
      stream: false,
      service: method.parent,
      method,
      requestMethod: "POST",
      url: createMethodUrl(options.baseUrl, method),
      header: requestHeader(method.methodKind, useBinaryFormat, timeoutMs, header, false),
      contextValues: contextValues !== null && contextValues !== void 0 ? contextValues : createContextValues(),
      message
    },
    next: async (req) => {
      var _a2;
      const useGet = options.useHttpGet === true && method.idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS;
      let body = null;
      if (useGet) {
        req = transformConnectPostToGetRequest(req, serialize(req.message), useBinaryFormat);
      } else {
        body = serialize(req.message);
      }
      const fetch2 = (_a2 = options.fetch) !== null && _a2 !== void 0 ? _a2 : globalThis.fetch;
      const response = await fetch2(req.url, Object.assign(Object.assign({}, fetchOptions), { method: req.requestMethod, headers: req.header, signal: req.signal, body }));
      const { isUnaryError, unaryError } = validateResponse(method.methodKind, useBinaryFormat, response.status, response.headers);
      if (isUnaryError) {
        throw errorFromJson(await response.json(), appendHeaders(...trailerDemux(response.headers)), unaryError);
      }
      const [demuxedHeader, demuxedTrailer] = trailerDemux(response.headers);
      return {
        stream: false,
        service: method.parent,
        method,
        header: demuxedHeader,
        message: useBinaryFormat ? parse2(new Uint8Array(await response.arrayBuffer())) : fromJson(method.output, await response.json(), getJsonOptions(options.jsonOptions)),
        trailer: demuxedTrailer
      };
    }
  });
}
async function fetchStream(options, method, signal, timeoutMs, header, input, contextValues) {
  var _a;
  const useBinaryFormat = (_a = options.useBinaryFormat) !== null && _a !== void 0 ? _a : false;
  return await runStreamingCall({
    interceptors: options.interceptors,
    timeoutMs,
    signal,
    req: {
      stream: true,
      service: method.parent,
      method,
      requestMethod: "POST",
      url: createMethodUrl(options.baseUrl, method),
      header: requestHeader(method.methodKind, useBinaryFormat, timeoutMs, header, false),
      contextValues: contextValues !== null && contextValues !== void 0 ? contextValues : createContextValues(),
      message: input
    },
    next: (req) => openFetchStream(options, method, req)
  });
}
async function openFetchStream(options, method, req) {
  var _a, _b;
  const useBinaryFormat = (_a = options.useBinaryFormat) !== null && _a !== void 0 ? _a : false;
  const { serialize, parse: parse2 } = createClientMethodSerializers(method, useBinaryFormat, options.jsonOptions, options.binaryOptions);
  const fetch2 = (_b = options.fetch) !== null && _b !== void 0 ? _b : globalThis.fetch;
  const response = await fetch2(req.url, Object.assign(Object.assign({}, fetchOptions), { method: req.requestMethod, headers: req.header, signal: req.signal, body: await createStreamRequestBody(req.message, serialize) }));
  validateResponse(method.methodKind, useBinaryFormat, response.status, response.headers);
  if (response.body === null) {
    throw "missing response body";
  }
  const trailer = new Headers();
  return Object.assign(Object.assign({}, req), { header: response.headers, trailer, message: parseStreamResponseBody(response.body, response.headers, trailer, parse2) });
}
async function createStreamRequestBody(input, serialize) {
  const r = await input[Symbol.asyncIterator]().next();
  if (r.done == true) {
    throw "missing request message";
  }
  return encodeEnvelope(0, serialize(r.value));
}
function parseStreamResponseBody(body, header, trailer, parse2) {
  return __asyncGenerator4(this, arguments, function* parseStreamResponseBody_1() {
    const reader = createEnvelopeReadableStream(body).getReader();
    let endStreamReceived = false;
    for (; ; ) {
      const result = yield __await4(reader.read());
      if (result.done) {
        break;
      }
      const { flags, data } = result.value;
      if ((flags & compressedFlag) === compressedFlag) {
        throw new ConnectError(`protocol error: received unsupported compressed output`, Code.Internal);
      }
      if ((flags & endStreamFlag) === endStreamFlag) {
        endStreamReceived = true;
        const endStream = endStreamFromJson(data);
        if (endStream.error) {
          const error = endStream.error;
          header.forEach((value, key) => {
            error.metadata.append(key, value);
          });
          throw error;
        }
        endStream.metadata.forEach((value, key) => trailer.set(key, value));
        continue;
      }
      yield yield __await4(parse2(data));
    }
    if (!endStreamReceived) {
      throw "missing EndStreamResponse";
    }
  });
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect-websocket/close-code.js
var closeCodeNormalClosure = 1e3;
var closeCodeInvalidFramePayloadData = 1007;
var closeCodeMessageTooBig = 1009;
var closeCodeConnectClientError = 3102;

// node_modules/@connectrpc/connect/dist/esm/protocol-connect-websocket/error.js
function protocolError(message, cause, code = Code.Internal) {
  return new ConnectError(`protocol error: ${message}`, code, void 0, void 0, cause);
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect-websocket/metadata.js
function encodeMetadata(metadata) {
  return JSON.stringify([...metadata]);
}
function decodeMetadata(payload) {
  try {
    const json2 = JSON.parse(payload);
    if (!Array.isArray(json2)) {
      throw new Error("must be an array");
    }
    const metadata = new Headers();
    for (const [index, entry] of json2.entries()) {
      const [key, ...values] = Array.isArray(entry) ? entry : [];
      if (typeof key !== "string" || !values.every((value) => typeof value === "string")) {
        throw new Error(`entry ${index} must be an array of strings`);
      }
      if (!keyRegExp.test(key)) {
        throw new Error(`key "${key}" must be a lowercase HTTP header name`);
      }
      if (metadata.has(key)) {
        throw new Error(`key "${key}" is repeated`);
      }
      if (values.length === 0) {
        throw new Error(`key "${key}" has no value`);
      }
      for (const value of values) {
        if (!valueRegExp.test(value)) {
          throw new Error(`key "${key}" value must be an ASCII HTTP header value`);
        }
        metadata.append(key, value);
      }
    }
    return metadata;
  } catch (e) {
    throw protocolError(`invalid metadata: ${e.message}`);
  }
}
function validateMetadata(metadata) {
  for (const [key, value] of metadata) {
    if (reservedKeyRegExp.test(key)) {
      throw new ConnectError(`header "${key}" is reserved, and cannot be sent as metadata`, Code.Internal);
    }
    if (!valueRegExp.test(value)) {
      throw new ConnectError(`header "${key}" must have an ASCII HTTP header value`, Code.Internal);
    }
  }
}
var keyRegExp = /^[a-z\d_!#$%&'*+.^`|~-]+$/;
var valueRegExp = /^[\t\x20-\x7e]*$/;
var reservedKeyRegExp = /* @__PURE__ */ new RegExp("^(accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|cookie|cookie2|date|dnt|expect|host|keep-alive|origin|referer|set-cookie|te|trailer|transfer-encoding|upgrade|via|x-http-method|x-http-method-override|x-method-override|proxy-.*|sec-.*|connect-.*|content-type|content-encoding)$");

// node_modules/@connectrpc/connect/dist/esm/protocol-connect-websocket/message.js
var markerBody = "B";
var markerMetadata = "M";
var markerServerEnd = "S";
var markerClientEnd = "C";
function encodeMessage({ marker, payload }) {
  if (typeof payload === "string") {
    return marker + payload;
  }
  const data = new Uint8Array(payload.length + 1);
  data[0] = marker.charCodeAt(0);
  data.set(payload, 1);
  return data;
}
function decodeMessage(data) {
  if (data.length === 0) {
    throw protocolError("empty message carries no marker");
  }
  const isText = typeof data === "string";
  const marker = isText ? data[0] : String.fromCharCode(data[0]);
  switch (marker) {
    case markerBody:
      return { marker, payload: isText ? data.slice(1) : data.subarray(1) };
    case markerMetadata:
    case markerServerEnd:
    case markerClientEnd:
      if (!isText) {
        throw protocolError(`${marker} message must be sent in a text frame`);
      }
      return { marker, payload: data.slice(1) };
    default:
      throw protocolError(`unknown marker "${marker}"`);
  }
}
function serializeMessage(message, desc, options) {
  switch (message.type) {
    case "metadata":
      return encodeMessage({
        marker: markerMetadata,
        payload: encodeMetadata(message.value)
      });
    case "body":
      try {
        return encodeMessage({
          marker: markerBody,
          payload: options.useBinaryFormat ? toBinary(desc, message.value, options.binaryOptions) : toJsonString(desc, message.value, options.jsonOptions)
        });
      } catch (e) {
        throw ConnectError.from(e, Code.Internal);
      }
    case "end": {
      if (message.value === void 0) {
        return encodeMessage({ marker: markerClientEnd, payload: "" });
      }
      const { metadata, error } = message.value;
      const endStream = endStreamToJson(metadata, error, options.jsonOptions);
      return encodeMessage({
        marker: markerServerEnd,
        payload: JSON.stringify(endStream)
      });
    }
  }
}
function deserializeMessage(data, desc, options) {
  const { marker, payload } = decodeMessage(data);
  switch (marker) {
    case markerBody: {
      const isBinary = typeof payload !== "string";
      if (isBinary !== options.useBinaryFormat) {
        throw protocolError(`B message must be sent in a ${options.useBinaryFormat ? "binary" : "text"} frame`);
      }
      try {
        const value = isBinary ? fromBinary(desc, payload, options.binaryOptions) : fromJsonString(desc, payload, getJsonOptions(options.jsonOptions));
        return { type: "body", value };
      } catch (e) {
        throw protocolError("B message has an invalid payload", e, Code.InvalidArgument);
      }
    }
    case markerMetadata:
      return { type: "metadata", value: decodeMetadata(payload) };
    case markerServerEnd:
      try {
        return { type: "end", value: endStreamFromJson(payload) };
      } catch (e) {
        throw protocolError("S message has an invalid payload", e);
      }
    case markerClientEnd:
      if (payload !== "") {
        throw protocolError("C message has a payload");
      }
      return { type: "end", value: void 0 };
  }
}

// node_modules/@connectrpc/connect/dist/esm/protocol-connect-websocket/query-params.js
var queryParamTimeoutMs = "connect-timeout-ms";

// node_modules/@connectrpc/connect/dist/esm/protocol-connect-websocket/subprotocol.js
var subprotocolProto = "connectrpc.1+proto";
var subprotocolJson = "connectrpc.1+json";

// node_modules/@connectrpc/connect-web/dist/esm/async-queue.js
function createAsyncQueue() {
  const items = [];
  const done = { done: true, value: void 0 };
  let didEnd = false;
  let wake;
  return {
    push(item) {
      if (didEnd) {
        return;
      }
      if (wake !== void 0) {
        wake({ done: false, value: item });
        wake = void 0;
        return;
      }
      items.push(item);
    },
    end() {
      didEnd = true;
      wake === null || wake === void 0 ? void 0 : wake(done);
    },
    next() {
      if (items.length > 0) {
        return Promise.resolve({ done: false, value: items.shift() });
      }
      if (didEnd) {
        return Promise.resolve(done);
      }
      return new Promise((resolve) => {
        wake = resolve;
      });
    }
  };
}

// node_modules/@connectrpc/connect-web/dist/esm/connect-websocket.js
var __asyncValues4 = function(o) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var m = o[Symbol.asyncIterator], i;
  return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function() {
    return this;
  }, i);
  function verb(n) {
    i[n] = o[n] && function(v) {
      return new Promise(function(resolve, reject) {
        v = o[n](v), settle(resolve, reject, v.done, v.value);
      });
    };
  }
  function settle(resolve, reject, d, v) {
    Promise.resolve(v).then(function(v2) {
      resolve({ value: v2, done: d });
    }, reject);
  }
};
var __await5 = function(v) {
  return this instanceof __await5 ? (this.v = v, this) : new __await5(v);
};
var __asyncGenerator5 = function(thisArg, _arguments, generator) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var g = generator.apply(thisArg, _arguments || []), i, q = [];
  return i = Object.create((typeof AsyncIterator === "function" ? AsyncIterator : Object).prototype), verb("next"), verb("throw"), verb("return", awaitReturn), i[Symbol.asyncIterator] = function() {
    return this;
  }, i;
  function awaitReturn(f) {
    return function(v) {
      return Promise.resolve(v).then(f, reject);
    };
  }
  function verb(n, f) {
    if (g[n]) {
      i[n] = function(v) {
        return new Promise(function(a, b) {
          q.push([n, v, a, b]) > 1 || resume(n, v);
        });
      };
      if (f) i[n] = f(i[n]);
    }
  }
  function resume(n, v) {
    try {
      step(g[n](v));
    } catch (e) {
      settle(q[0][3], e);
    }
  }
  function step(r) {
    r.value instanceof __await5 ? Promise.resolve(r.value.v).then(fulfill, reject) : settle(q[0][2], r);
  }
  function fulfill(value) {
    resume("next", value);
  }
  function reject(value) {
    resume("throw", value);
  }
  function settle(f, v) {
    if (f(v), q.shift(), q.length) resume(q[0][0], q[0][1]);
  }
};
async function webSocketStream(options, method, signal, timeoutMs, header, input, contextValues) {
  return await runStreamingCall({
    interceptors: options.interceptors,
    timeoutMs,
    signal,
    req: {
      stream: true,
      service: method.parent,
      method,
      requestMethod: "GET",
      url: createWebSocketUrl(options.baseUrl, method, timeoutMs),
      header: new Headers(header),
      contextValues: contextValues !== null && contextValues !== void 0 ? contextValues : createContextValues(),
      message: input
    },
    next: (req) => openWebSocketStream(options, method, req)
  });
}
function createWebSocketUrl(baseUrl, method, timeoutMs) {
  var _a, _b, _c;
  let url2;
  try {
    url2 = new URL(baseUrl || "/", (_b = (_a = globalThis.document) === null || _a === void 0 ? void 0 : _a.baseURI) !== null && _b !== void 0 ? _b : (_c = globalThis.location) === null || _c === void 0 ? void 0 : _c.href);
  } catch (_) {
    throw new ConnectError(`cannot resolve base URL "${baseUrl}"`, Code.Internal);
  }
  switch (url2.protocol) {
    case "http:":
      url2.protocol = "ws:";
      break;
    case "https:":
      url2.protocol = "wss:";
      break;
    default:
      throw new ConnectError(`base URL scheme "${url2.protocol}" must be http or https`, Code.Internal);
  }
  url2.pathname = createMethodUrl(url2.pathname, method);
  url2.hash = "";
  if (timeoutMs !== void 0) {
    url2.searchParams.set(queryParamTimeoutMs, `${timeoutMs}`);
  }
  return url2.toString();
}
async function openWebSocketStream(options, method, req) {
  var _a;
  const requestHeader2 = new Headers(req.header);
  validateMetadata(requestHeader2);
  const serializationOptions = {
    jsonOptions: options.jsonOptions,
    binaryOptions: options.binaryOptions,
    useBinaryFormat: (_a = options.useBinaryFormat) !== null && _a !== void 0 ? _a : false
  };
  const subprotocol = serializationOptions.useBinaryFormat ? subprotocolProto : subprotocolJson;
  req.signal.throwIfAborted();
  const socket = new WebSocket(req.url, [subprotocol]);
  socket.binaryType = "arraybuffer";
  const messageQueue = createAsyncQueue();
  function close(closeCode, reason) {
    messageQueue.end();
    const { read: read2 } = new TextEncoder().encodeInto(reason !== null && reason !== void 0 ? reason : "", new Uint8Array(123));
    socket.close(closeCode, reason === null || reason === void 0 ? void 0 : reason.slice(0, read2));
  }
  req.signal.addEventListener("abort", () => close(closeCodeNormalClosure), {
    once: true
  });
  const closed = new Promise((resolve) => {
    socket.addEventListener("close", (event) => {
      messageQueue.end();
      resolve(event.code);
    });
  });
  let failed = false;
  socket.addEventListener("error", () => {
    failed = true;
    messageQueue.end();
  });
  let serverEnded = false;
  socket.addEventListener("message", (event) => {
    if (failed) {
      return;
    }
    serverEnded || (serverEnded = typeof event.data === "string" && event.data[0] === "S");
    messageQueue.push(typeof event.data === "string" ? event.data : new Uint8Array(event.data));
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    req.signal.addEventListener("abort", () => reject(getAbortSignalReason(req.signal)), {
      once: true
    });
    void closed.then(() => reject(new ConnectError("WebSocket connection failed: check that the server supports WebSocket for Connect and allows this origin", Code.Unavailable)));
  });
  if (socket.protocol !== subprotocol) {
    const error = protocolError(`unexpected subprotocol "${socket.protocol}"`);
    close(closeCodeConnectClientError, error.rawMessage);
    throw error;
  }
  let sendError;
  function send(message2) {
    if (!req.signal.aborted && !serverEnded) {
      socket.send(serializeMessage(message2, method.input, serializationOptions));
    }
  }
  async function sendMessages() {
    var _a2, e_1, _b, _c;
    try {
      send({ type: "metadata", value: requestHeader2 });
      try {
        for (var _d = true, _e = __asyncValues4(req.message), _f; _f = await _e.next(), _a2 = _f.done, !_a2; _d = true) {
          _c = _f.value;
          _d = false;
          const message2 = _c;
          send({ type: "body", value: message2 });
        }
      } catch (e_1_1) {
        e_1 = { error: e_1_1 };
      } finally {
        try {
          if (!_d && !_a2 && (_b = _e.return)) await _b.call(_e);
        } finally {
          if (e_1) throw e_1.error;
        }
      }
      send({ type: "end", value: void 0 });
    } catch (e) {
      if (serverEnded) {
        return;
      }
      sendError = ConnectError.from(e);
      close(closeCodeConnectClientError, sendError.rawMessage);
    }
  }
  void sendMessages();
  const trailer = new Headers();
  async function read() {
    try {
      const result = await messageQueue.next();
      if (result.done !== true) {
        return deserializeMessage(result.value, method.output, serializationOptions);
      }
    } catch (e) {
      const error = ConnectError.from(e);
      close(closeCodeConnectClientError, error.rawMessage);
      throw error;
    }
    if (req.signal.aborted) {
      throw ConnectError.from(getAbortSignalReason(req.signal), Code.Canceled);
    }
    throw sendError !== null && sendError !== void 0 ? sendError : errorFromCloseCode(await closed);
  }
  const message = await read();
  if (message.type !== "metadata") {
    const error = protocolError("first message is not metadata");
    close(closeCodeConnectClientError, error.rawMessage);
    throw error;
  }
  const header = message.value;
  function readBodies() {
    return __asyncGenerator5(this, arguments, function* readBodies_1() {
      let message2 = yield __await5(read());
      let count = 0;
      while (message2.type === "body") {
        if (method.methodKind === "client_streaming" && ++count > 1) {
          const error2 = protocolError("received extra messages for client streaming method", void 0, Code.Unimplemented);
          close(closeCodeConnectClientError, error2.rawMessage);
          throw error2;
        }
        yield yield __await5(message2.value);
        message2 = yield __await5(read());
      }
      if (message2.type !== "end" || message2.value === void 0) {
        const error2 = protocolError(`unexpected ${message2.type === "metadata" ? "M" : "C"} message`);
        close(closeCodeConnectClientError, error2.rawMessage);
        throw error2;
      }
      close(closeCodeNormalClosure);
      const { error, metadata } = message2.value;
      if (error !== void 0) {
        header.forEach((value, key) => {
          error.metadata.append(key, value);
        });
        throw error;
      }
      metadata.forEach((value, key) => {
        trailer.append(key, value);
      });
    });
  }
  return Object.assign(Object.assign({}, req), { header, trailer, message: readBodies() });
}
function errorFromCloseCode(closeCode) {
  let code;
  switch (closeCode) {
    case closeCodeMessageTooBig:
      code = Code.ResourceExhausted;
      break;
    case closeCodeInvalidFramePayloadData:
      code = Code.Internal;
      break;
    default:
      code = Code.Unavailable;
  }
  return new ConnectError(`connection closed with code ${closeCode} before the end of the stream`, code);
}

// node_modules/@connectrpc/connect-web/dist/esm/connect-transport.js
function createConnectTransport(options) {
  return {
    async unary(method, signal, timeoutMs, header, message, contextValues) {
      return await fetchUnary(options, method, signal, resolveTimeoutMs(timeoutMs, options.defaultTimeoutMs), header, message, contextValues);
    },
    async stream(method, signal, timeoutMs, header, input, contextValues) {
      if (method.methodKind === "server_streaming") {
        return await fetchStream(options, method, signal, resolveTimeoutMs(timeoutMs, options.defaultTimeoutMs), header, input, contextValues);
      }
      return await webSocketStream(options, method, signal, resolveTimeoutMs(timeoutMs, options.defaultTimeoutMs), header, input, contextValues);
    }
  };
}

// node_modules/e2b/dist/index.mjs
import fs from "node:fs";
import stream from "node:stream";

// node_modules/e2b/node_modules/chalk/source/vendor/ansi-styles/index.js
var ANSI_BACKGROUND_OFFSET = 10;
var wrapAnsi16 = (offset = 0) => (code) => `\x1B[${code + offset}m`;
var wrapAnsi256 = (offset = 0) => (code) => `\x1B[${38 + offset};5;${code}m`;
var wrapAnsi16m = (offset = 0) => (red, green, blue) => `\x1B[${38 + offset};2;${red};${green};${blue}m`;
var styles = {
  modifier: {
    reset: [0, 0],
    // 21 isn't widely supported and 22 does the same thing
    bold: [1, 22],
    dim: [2, 22],
    italic: [3, 23],
    underline: [4, 24],
    overline: [53, 55],
    inverse: [7, 27],
    hidden: [8, 28],
    strikethrough: [9, 29]
  },
  color: {
    black: [30, 39],
    red: [31, 39],
    green: [32, 39],
    yellow: [33, 39],
    blue: [34, 39],
    magenta: [35, 39],
    cyan: [36, 39],
    white: [37, 39],
    // Bright color
    blackBright: [90, 39],
    gray: [90, 39],
    // Alias of `blackBright`
    grey: [90, 39],
    // Alias of `blackBright`
    redBright: [91, 39],
    greenBright: [92, 39],
    yellowBright: [93, 39],
    blueBright: [94, 39],
    magentaBright: [95, 39],
    cyanBright: [96, 39],
    whiteBright: [97, 39]
  },
  bgColor: {
    bgBlack: [40, 49],
    bgRed: [41, 49],
    bgGreen: [42, 49],
    bgYellow: [43, 49],
    bgBlue: [44, 49],
    bgMagenta: [45, 49],
    bgCyan: [46, 49],
    bgWhite: [47, 49],
    // Bright color
    bgBlackBright: [100, 49],
    bgGray: [100, 49],
    // Alias of `bgBlackBright`
    bgGrey: [100, 49],
    // Alias of `bgBlackBright`
    bgRedBright: [101, 49],
    bgGreenBright: [102, 49],
    bgYellowBright: [103, 49],
    bgBlueBright: [104, 49],
    bgMagentaBright: [105, 49],
    bgCyanBright: [106, 49],
    bgWhiteBright: [107, 49]
  }
};
var modifierNames = Object.keys(styles.modifier);
var foregroundColorNames = Object.keys(styles.color);
var backgroundColorNames = Object.keys(styles.bgColor);
var colorNames = [...foregroundColorNames, ...backgroundColorNames];
function assembleStyles() {
  const codes = /* @__PURE__ */ new Map();
  for (const [groupName, group] of Object.entries(styles)) {
    for (const [styleName, style] of Object.entries(group)) {
      styles[styleName] = {
        open: `\x1B[${style[0]}m`,
        close: `\x1B[${style[1]}m`
      };
      group[styleName] = styles[styleName];
      codes.set(style[0], style[1]);
    }
    Object.defineProperty(styles, groupName, {
      value: group,
      enumerable: false
    });
  }
  Object.defineProperty(styles, "codes", {
    value: codes,
    enumerable: false
  });
  styles.color.close = "\x1B[39m";
  styles.bgColor.close = "\x1B[49m";
  styles.color.ansi = wrapAnsi16();
  styles.color.ansi256 = wrapAnsi256();
  styles.color.ansi16m = wrapAnsi16m();
  styles.bgColor.ansi = wrapAnsi16(ANSI_BACKGROUND_OFFSET);
  styles.bgColor.ansi256 = wrapAnsi256(ANSI_BACKGROUND_OFFSET);
  styles.bgColor.ansi16m = wrapAnsi16m(ANSI_BACKGROUND_OFFSET);
  Object.defineProperties(styles, {
    rgbToAnsi256: {
      value(red, green, blue) {
        if (red === green && green === blue) {
          if (red < 8) {
            return 16;
          }
          if (red > 248) {
            return 231;
          }
          return Math.round((red - 8) / 247 * 24) + 232;
        }
        return 16 + 36 * Math.round(red / 255 * 5) + 6 * Math.round(green / 255 * 5) + Math.round(blue / 255 * 5);
      },
      enumerable: false
    },
    hexToRgb: {
      value(hex) {
        const matches = /[a-f\d]{6}|[a-f\d]{3}/i.exec(hex.toString(16));
        if (!matches) {
          return [0, 0, 0];
        }
        let [colorString] = matches;
        if (colorString.length === 3) {
          colorString = [...colorString].map((character) => character + character).join("");
        }
        const integer = Number.parseInt(colorString, 16);
        return [
          /* eslint-disable no-bitwise */
          integer >> 16 & 255,
          integer >> 8 & 255,
          integer & 255
          /* eslint-enable no-bitwise */
        ];
      },
      enumerable: false
    },
    hexToAnsi256: {
      value: (hex) => styles.rgbToAnsi256(...styles.hexToRgb(hex)),
      enumerable: false
    },
    ansi256ToAnsi: {
      value(code) {
        if (code < 8) {
          return 30 + code;
        }
        if (code < 16) {
          return 90 + (code - 8);
        }
        let red;
        let green;
        let blue;
        if (code >= 232) {
          red = ((code - 232) * 10 + 8) / 255;
          green = red;
          blue = red;
        } else {
          code -= 16;
          const remainder = code % 36;
          red = Math.floor(code / 36) / 5;
          green = Math.floor(remainder / 6) / 5;
          blue = remainder % 6 / 5;
        }
        const value = Math.max(red, green, blue) * 2;
        if (value === 0) {
          return 30;
        }
        let result = 30 + (Math.round(blue) << 2 | Math.round(green) << 1 | Math.round(red));
        if (value === 2) {
          result += 60;
        }
        return result;
      },
      enumerable: false
    },
    rgbToAnsi: {
      value: (red, green, blue) => styles.ansi256ToAnsi(styles.rgbToAnsi256(red, green, blue)),
      enumerable: false
    },
    hexToAnsi: {
      value: (hex) => styles.ansi256ToAnsi(styles.hexToAnsi256(hex)),
      enumerable: false
    }
  });
  return styles;
}
var ansiStyles = assembleStyles();
var ansi_styles_default = ansiStyles;

// node_modules/e2b/node_modules/chalk/source/vendor/supports-color/browser.js
var level = (() => {
  if (!("navigator" in globalThis)) {
    return 0;
  }
  if (globalThis.navigator.userAgentData) {
    const brand = navigator.userAgentData.brands.find(({ brand: brand2 }) => brand2 === "Chromium");
    if (brand && brand.version > 93) {
      return 3;
    }
  }
  if (/\b(Chrome|Chromium)\//.test(globalThis.navigator.userAgent)) {
    return 1;
  }
  return 0;
})();
var colorSupport = level !== 0 && {
  level,
  hasBasic: true,
  has256: level >= 2,
  has16m: level >= 3
};
var supportsColor = {
  stdout: colorSupport,
  stderr: colorSupport
};
var browser_default = supportsColor;

// node_modules/e2b/node_modules/chalk/source/utilities.js
function stringReplaceAll(string, substring, replacer) {
  let index = string.indexOf(substring);
  if (index === -1) {
    return string;
  }
  const substringLength = substring.length;
  let endIndex = 0;
  let returnValue = "";
  do {
    returnValue += string.slice(endIndex, index) + substring + replacer;
    endIndex = index + substringLength;
    index = string.indexOf(substring, endIndex);
  } while (index !== -1);
  returnValue += string.slice(endIndex);
  return returnValue;
}
function stringEncaseCRLFWithFirstIndex(string, prefix, postfix, index) {
  let endIndex = 0;
  let returnValue = "";
  do {
    const gotCR = string[index - 1] === "\r";
    returnValue += string.slice(endIndex, gotCR ? index - 1 : index) + prefix + (gotCR ? "\r\n" : "\n") + postfix;
    endIndex = index + 1;
    index = string.indexOf("\n", endIndex);
  } while (index !== -1);
  returnValue += string.slice(endIndex);
  return returnValue;
}

// node_modules/e2b/node_modules/chalk/source/index.js
var { stdout: stdoutColor, stderr: stderrColor } = browser_default;
var GENERATOR = Symbol("GENERATOR");
var STYLER = Symbol("STYLER");
var IS_EMPTY = Symbol("IS_EMPTY");
var levelMapping = [
  "ansi",
  "ansi",
  "ansi256",
  "ansi16m"
];
var styles2 = /* @__PURE__ */ Object.create(null);
var applyOptions = (object, options = {}) => {
  if (options.level && !(Number.isInteger(options.level) && options.level >= 0 && options.level <= 3)) {
    throw new Error("The `level` option should be an integer from 0 to 3");
  }
  const colorLevel = stdoutColor ? stdoutColor.level : 0;
  object.level = options.level === void 0 ? colorLevel : options.level;
};
var chalkFactory = (options) => {
  const chalk2 = (...strings) => strings.join(" ");
  applyOptions(chalk2, options);
  Object.setPrototypeOf(chalk2, createChalk.prototype);
  return chalk2;
};
function createChalk(options) {
  return chalkFactory(options);
}
Object.setPrototypeOf(createChalk.prototype, Function.prototype);
for (const [styleName, style] of Object.entries(ansi_styles_default)) {
  styles2[styleName] = {
    get() {
      const builder = createBuilder(this, createStyler(style.open, style.close, this[STYLER]), this[IS_EMPTY]);
      Object.defineProperty(this, styleName, { value: builder });
      return builder;
    }
  };
}
styles2.visible = {
  get() {
    const builder = createBuilder(this, this[STYLER], true);
    Object.defineProperty(this, "visible", { value: builder });
    return builder;
  }
};
var getModelAnsi = (model, level2, type, ...arguments_) => {
  if (model === "rgb") {
    if (level2 === "ansi16m") {
      return ansi_styles_default[type].ansi16m(...arguments_);
    }
    if (level2 === "ansi256") {
      return ansi_styles_default[type].ansi256(ansi_styles_default.rgbToAnsi256(...arguments_));
    }
    return ansi_styles_default[type].ansi(ansi_styles_default.rgbToAnsi(...arguments_));
  }
  if (model === "hex") {
    return getModelAnsi("rgb", level2, type, ...ansi_styles_default.hexToRgb(...arguments_));
  }
  return ansi_styles_default[type][model](...arguments_);
};
var usedModels = ["rgb", "hex", "ansi256"];
for (const model of usedModels) {
  styles2[model] = {
    get() {
      const { level: level2 } = this;
      return function(...arguments_) {
        const styler = createStyler(getModelAnsi(model, levelMapping[level2], "color", ...arguments_), ansi_styles_default.color.close, this[STYLER]);
        return createBuilder(this, styler, this[IS_EMPTY]);
      };
    }
  };
  const bgModel = "bg" + model[0].toUpperCase() + model.slice(1);
  styles2[bgModel] = {
    get() {
      const { level: level2 } = this;
      return function(...arguments_) {
        const styler = createStyler(getModelAnsi(model, levelMapping[level2], "bgColor", ...arguments_), ansi_styles_default.bgColor.close, this[STYLER]);
        return createBuilder(this, styler, this[IS_EMPTY]);
      };
    }
  };
}
var proto = Object.defineProperties(() => {
}, {
  ...styles2,
  level: {
    enumerable: true,
    get() {
      return this[GENERATOR].level;
    },
    set(level2) {
      this[GENERATOR].level = level2;
    }
  }
});
var createStyler = (open, close, parent) => {
  let openAll;
  let closeAll;
  if (parent === void 0) {
    openAll = open;
    closeAll = close;
  } else {
    openAll = parent.openAll + open;
    closeAll = close + parent.closeAll;
  }
  return {
    open,
    close,
    openAll,
    closeAll,
    parent
  };
};
var createBuilder = (self, _styler, _isEmpty) => {
  const builder = (...arguments_) => applyStyle(builder, arguments_.length === 1 ? "" + arguments_[0] : arguments_.join(" "));
  Object.setPrototypeOf(builder, proto);
  builder[GENERATOR] = self;
  builder[STYLER] = _styler;
  builder[IS_EMPTY] = _isEmpty;
  return builder;
};
var applyStyle = (self, string) => {
  if (self.level <= 0 || !string) {
    return self[IS_EMPTY] ? "" : string;
  }
  let styler = self[STYLER];
  if (styler === void 0) {
    return string;
  }
  const { openAll, closeAll } = styler;
  if (string.includes("\x1B")) {
    while (styler !== void 0) {
      string = stringReplaceAll(string, styler.close, styler.open);
      styler = styler.parent;
    }
  }
  const lfIndex = string.indexOf("\n");
  if (lfIndex !== -1) {
    string = stringEncaseCRLFWithFirstIndex(string, closeAll, openAll, lfIndex);
  }
  return openAll + string + closeAll;
};
Object.defineProperties(createChalk.prototype, styles2);
var chalk = createChalk();
var chalkStderr = createChalk({ level: stderrColor ? stderrColor.level : 0 });
var source_default = chalk;

// node_modules/e2b/dist/index.mjs
import crypto$1 from "node:crypto";
import os from "node:os";
import path from "node:path";
import url from "node:url";

// node_modules/@e2b/dockerfile-utils/dist/index.mjs
function _typeof(o) {
  "@babel/helpers - typeof";
  return _typeof = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof(o);
}
function toPrimitive(t, r) {
  if ("object" != _typeof(t) || !t) return t;
  var e = t[Symbol.toPrimitive];
  if (void 0 !== e) {
    var i = e.call(t, r || "default");
    if ("object" != _typeof(i)) return i;
    throw new TypeError("@@toPrimitive must return a primitive value.");
  }
  return ("string" === r ? String : Number)(t);
}
function toPropertyKey(t) {
  var i = toPrimitive(t, "string");
  return "symbol" == _typeof(i) ? i : i + "";
}
function _defineProperty(e, r, t) {
  return (r = toPropertyKey(r)) in e ? Object.defineProperty(e, r, {
    value: t,
    enumerable: true,
    configurable: true,
    writable: true
  }) : e[r] = t, e;
}
var EOF = null;
function isSpace(ch) {
  return /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/.test(ch);
}
function unicodeCharClass(property, ascii) {
  try {
    return new RegExp(`^\\p{${property}}$`, "u");
  } catch (_unused) {
    return new RegExp(`^[${ascii}]$`);
  }
}
var LETTER = unicodeCharClass("L", "A-Za-z");
var DIGIT = unicodeCharClass("Nd", "0-9");
function isLetter(ch) {
  return LETTER.test(ch);
}
function isDigit(ch) {
  return DIGIT.test(ch);
}
function isSpecialParam(ch) {
  return "@*#?-$!0".includes(ch);
}
var Scanner = class {
  constructor(input) {
    _defineProperty(this, "chars", void 0);
    _defineProperty(this, "pos", 0);
    this.chars = Array.from(input);
  }
  peek() {
    return this.pos < this.chars.length ? this.chars[this.pos] : EOF;
  }
  next() {
    return this.pos < this.chars.length ? this.chars[this.pos++] : EOF;
  }
};
var Words = class {
  constructor() {
    _defineProperty(this, "words", []);
    _defineProperty(this, "buf", "");
    _defineProperty(this, "inWord", false);
  }
  addChar(ch) {
    if (isSpace(ch) && this.inWord) {
      if (this.buf.length !== 0) {
        this.words.push(this.buf);
        this.buf = "";
        this.inWord = false;
      }
    } else if (!isSpace(ch)) this.addRawChar(ch);
  }
  addRawChar(ch) {
    this.buf += ch;
    this.inWord = true;
  }
  addString(str) {
    for (const ch of str) this.addChar(ch);
  }
  addRawString(str) {
    this.buf += str;
    this.inWord = true;
  }
  getWords() {
    if (this.buf.length > 0) {
      this.words.push(this.buf);
      this.buf = "";
      this.inWord = false;
    }
    return this.words;
  }
};
var ShellLex = class {
  constructor(escapeToken, options = {}) {
    var _options$rawQuotes, _options$rawEscapes, _options$skipProcessQ, _options$env, _options$skipUnsetEnv;
    _defineProperty(this, "escapeToken", void 0);
    _defineProperty(this, "rawQuotes", void 0);
    _defineProperty(this, "rawEscapes", void 0);
    _defineProperty(this, "skipProcessQuotes", void 0);
    _defineProperty(this, "env", void 0);
    _defineProperty(this, "skipUnsetEnv", void 0);
    this.escapeToken = escapeToken;
    this.rawQuotes = (_options$rawQuotes = options.rawQuotes) !== null && _options$rawQuotes !== void 0 ? _options$rawQuotes : false;
    this.rawEscapes = (_options$rawEscapes = options.rawEscapes) !== null && _options$rawEscapes !== void 0 ? _options$rawEscapes : false;
    this.skipProcessQuotes = (_options$skipProcessQ = options.skipProcessQuotes) !== null && _options$skipProcessQ !== void 0 ? _options$skipProcessQ : false;
    this.env = (_options$env = options.env) !== null && _options$env !== void 0 ? _options$env : /* @__PURE__ */ new Map();
    this.skipUnsetEnv = (_options$skipUnsetEnv = options.skipUnsetEnv) !== null && _options$skipUnsetEnv !== void 0 ? _options$skipUnsetEnv : true;
  }
  /** Process a single word: remove quotes/escapes, keep whitespace. */
  processWord(word) {
    return this.process(word).result;
  }
  /** Process a line into whitespace separated words, honoring quotes. */
  processWords(word) {
    return this.process(word).words;
  }
  process(word) {
    const sw = new ShellWord(new Scanner(word), this.escapeToken, this.rawQuotes, this.rawEscapes, this.skipProcessQuotes, this.env, this.skipUnsetEnv);
    try {
      return sw.processStopOn(EOF, this.rawEscapes);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`failed to process ${JSON.stringify(word)}: ${message}`);
    }
  }
};
var ShellWord = class {
  constructor(scanner, escapeToken, rawQuotes, rawEscapes, skipProcessQuotes, env, skipUnsetEnv) {
    this.scanner = scanner;
    this.escapeToken = escapeToken;
    this.rawQuotes = rawQuotes;
    this.rawEscapes = rawEscapes;
    this.skipProcessQuotes = skipProcessQuotes;
    this.env = env;
    this.skipUnsetEnv = skipUnsetEnv;
  }
  processStopOn(stopChar, rawEscapes) {
    let result = "";
    const words = new Words();
    const previousRawEscapes = this.rawEscapes;
    this.rawEscapes = rawEscapes;
    try {
      while (this.scanner.peek() !== EOF) {
        let ch = this.scanner.peek();
        if (stopChar !== EOF && ch === stopChar) {
          this.scanner.next();
          return {
            result,
            words: words.getWords()
          };
        }
        const fn = this.specialHandler(ch);
        if (fn) {
          const tmp = fn();
          result += tmp;
          if (ch === "$") words.addString(tmp);
          else words.addRawString(tmp);
          continue;
        }
        ch = this.scanner.next();
        if (ch === this.escapeToken) {
          if (this.rawEscapes) {
            words.addRawChar(ch);
            result += ch;
          }
          const next = this.scanner.next();
          if (next === EOF) break;
          ch = next;
          words.addRawChar(ch);
        } else words.addChar(ch);
        result += ch;
      }
    } finally {
      this.rawEscapes = previousRawEscapes;
    }
    if (stopChar !== EOF) throw new Error(`unexpected end of statement while looking for matching ${stopChar}`);
    return {
      result,
      words: words.getWords()
    };
  }
  specialHandler(ch) {
    switch (ch) {
      case "$":
        return () => this.processDollar();
      case "<":
        return () => this.processPossibleHeredoc();
      case "'":
        return this.skipProcessQuotes ? void 0 : () => this.processSingleQuote();
      case '"':
        return this.skipProcessQuotes ? void 0 : () => this.processDoubleQuote();
      default:
        return;
    }
  }
  processSingleQuote() {
    let result = "";
    let ch = this.scanner.next();
    if (this.rawQuotes) result += ch;
    for (; ; ) {
      const next = this.scanner.next();
      if (next === EOF) throw new Error("unexpected end of statement while looking for matching single-quote");
      ch = next;
      if (ch === "'") {
        if (this.rawQuotes) result += ch;
        return result;
      }
      result += ch;
    }
  }
  processDoubleQuote() {
    let result = "";
    const open = this.scanner.next();
    if (this.rawQuotes) result += open;
    for (; ; ) {
      const peeked = this.scanner.peek();
      if (peeked === EOF) throw new Error("unexpected end of statement while looking for matching double-quote");
      if (peeked === '"') {
        const ch2 = this.scanner.next();
        if (this.rawQuotes) result += ch2;
        return result;
      }
      if (peeked === "$") {
        result += this.processDollar();
        continue;
      }
      let ch = this.scanner.next();
      if (ch === this.escapeToken) {
        if (this.rawEscapes) result += ch;
        const after = this.scanner.peek();
        if (after === EOF) continue;
        if (after === '"' || after === "$" || after === this.escapeToken) ch = this.scanner.next();
      }
      result += ch;
    }
  }
  processDollar() {
    this.scanner.next();
    if (this.scanner.peek() !== "{") {
      const name2 = this.processName();
      if (name2 === "") return "$";
      const value2 = this.env.get(name2);
      if (value2 === void 0 && this.skipUnsetEnv) return "$" + name2;
      return value2 !== null && value2 !== void 0 ? value2 : "";
    }
    this.scanner.next();
    const first = this.scanner.peek();
    if (first === EOF) throw new Error("syntax error: missing '}'");
    if (first === "{" || first === "}" || first === ":") throw new Error("syntax error: bad substitution");
    const name = this.processName();
    let ch = this.scanner.next();
    if (ch === EOF) throw new Error("syntax error: missing '}'");
    let chs = ch;
    const value = this.env.get(name);
    if (ch === "}") {
      if (value === void 0 && this.skipUnsetEnv) return "${" + name + "}";
      return value !== null && value !== void 0 ? value : "";
    }
    let nullIsUnset = false;
    if (ch === ":") {
      nullIsUnset = true;
      const modifier = this.scanner.next();
      if (modifier === EOF) throw new Error("syntax error: missing '}'");
      ch = modifier;
      chs += ch;
    }
    if (!nullIsUnset) {
      if (ch === "/") return this.processDollarReplace(name);
      if (!"+-?#%".includes(ch)) throw new Error(`unsupported modifier (${chs}) in substitution`);
    }
    const rawEscapes = ch === "#" || ch === "%";
    if (nullIsUnset && rawEscapes) throw new Error(`unsupported modifier (${chs}) in substitution`);
    const word = this.processStopOnOrMissingBrace("}", rawEscapes);
    if (value === void 0 && this.skipUnsetEnv) return "${" + name + chs + word + "}";
    const unset = value === void 0 || nullIsUnset && value === "";
    switch (ch) {
      case "-":
        return unset ? word : value;
      case "+":
        return unset ? "" : word;
      case "?":
        if (value === void 0) throw new Error(`${name}: ${word || "is not allowed to be unset"}`);
        if (unset) throw new Error(`${name}: ${word || "is not allowed to be empty"}`);
        return value;
      case "#":
      case "%": {
        const greedy = word.startsWith(ch);
        const pattern = greedy ? word.slice(1) : word;
        return ch === "%" ? trimSuffix(pattern, value !== null && value !== void 0 ? value : "", greedy) : trimPrefix(pattern, value !== null && value !== void 0 ? value : "", greedy);
      }
      default:
        throw new Error(`unsupported modifier (${chs}) in substitution`);
    }
  }
  processDollarReplace(name) {
    let op = "/";
    if (this.scanner.peek() === "/") {
      this.scanner.next();
      op = "//";
    }
    let pattern;
    try {
      pattern = this.processStopOn("/", true).result;
    } catch (err) {
      if (this.scanner.peek() === EOF) throw new Error("syntax error: missing '/' in ${}");
      throw err;
    }
    const replacement = this.processStopOnOrMissingBrace("}", true);
    const value = this.env.get(name);
    if (value === void 0 && this.skipUnsetEnv) return "${" + name + op + pattern + "/" + replacement + "}";
    const re = shellPatternToRegex(pattern, true, false, op === "//");
    return (value !== null && value !== void 0 ? value : "").replace(re, () => replacement);
  }
  processStopOnOrMissingBrace(stopChar, rawEscapes) {
    try {
      return this.processStopOn(stopChar, rawEscapes).result;
    } catch (err) {
      if (this.scanner.peek() === EOF) throw new Error("syntax error: missing '}'");
      throw err;
    }
  }
  processName() {
    let name = "";
    for (; ; ) {
      const ch = this.scanner.peek();
      if (ch === EOF) break;
      if (name.length === 0 && isDigit(ch)) {
        let digits = "";
        for (; ; ) {
          const d = this.scanner.peek();
          if (d === EOF || !isDigit(d)) break;
          digits += this.scanner.next();
        }
        return digits;
      }
      if (name.length === 0 && isSpecialParam(ch)) return this.scanner.next();
      if (!isLetter(ch) && !isDigit(ch) && ch !== "_") break;
      name += this.scanner.next();
    }
    return name;
  }
  processPossibleHeredoc() {
    this.scanner.next();
    if (this.scanner.peek() !== "<") return "<";
    this.scanner.next();
    let space = "";
    for (; ; ) {
      const ch = this.scanner.peek();
      if (ch !== "	" && ch !== "\r" && ch !== " ") break;
      space += this.scanner.next();
    }
    return "<<" + space;
  }
};
function shellPatternToRegex(pattern, greedy, anchored, global2 = false) {
  const chars = Array.from(pattern);
  let out = anchored ? "^" : "";
  const star = greedy ? ".*" : ".*?";
  for (let i = 0; i < chars.length; i++) {
    let ch = chars[i];
    if (ch === "*") {
      out += star;
      continue;
    }
    if (ch === "?") {
      out += ".";
      continue;
    }
    if (ch === "\\") {
      const next = chars[i + 1];
      if (next === "}" || next === "/") continue;
      i++;
      if (next !== "*" && next !== "?" && next !== "\\") throw new Error(`invalid pattern (${pattern}) in substitution: invalid escape '\\${next !== null && next !== void 0 ? next : ""}'`);
      ch = next;
    }
    if ("[]{}.+()|^$*?\\".includes(ch)) out += "\\";
    out += ch;
  }
  return new RegExp(out, global2 ? "gu" : "u");
}
function trimPrefix(pattern, value, greedy) {
  return value.replace(shellPatternToRegex(pattern, greedy, true), "");
}
function reversePattern(pattern) {
  const chars = Array.from(pattern);
  const out = [];
  for (let i = 0; i < chars.length; i++) if (chars[i] === "\\" && i + 1 < chars.length) {
    out.unshift(chars[i], chars[i + 1]);
    i++;
  } else out.unshift(chars[i]);
  return out.join("");
}
function reverseString(str) {
  return Array.from(str).reverse().join("");
}
function trimSuffix(pattern, value, greedy) {
  return reverseString(trimPrefix(reversePattern(pattern), reverseString(value), greedy));
}
var DockerfileSyntaxError = class extends Error {
  constructor(message, line) {
    super(line === void 0 ? `Dockerfile parse error: ${message}` : `Dockerfile parse error on line ${line}: ${message}`);
    this.line = line;
    this.name = "DockerfileSyntaxError";
  }
};
var DEFAULT_ESCAPE_TOKEN = "\\";
function withLine(line, fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DockerfileSyntaxError) throw err;
    throw new DockerfileSyntaxError(err instanceof Error ? err.message : String(err), line);
  }
}
var WHITESPACE = /[\t\v\f\r ]+/;
var DIRECTIVE = /^#\s*([a-zA-Z][a-zA-Z0-9]*)\s*=\s*(.+?)\s*$/;
var VALID_DIRECTIVES = /* @__PURE__ */ new Set([
  "syntax",
  "escape",
  "check"
]);
var HEREDOC_INSTRUCTIONS = /* @__PURE__ */ new Set([
  "ADD",
  "COPY",
  "RUN"
]);
function trimNewline(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === "\n" || line[end - 1] === "\r")) end--;
  return line.slice(0, end);
}
function trimLeadingWhitespace(line) {
  let start = 0;
  while (start < line.length && isSpace(line[start])) start++;
  return line.slice(start);
}
function isComment(line) {
  return trimLeadingWhitespace(line).startsWith("#");
}
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function splitLines(content) {
  var _content$match;
  return (_content$match = content.match(/[^\n]*\n|[^\n]+$/g)) !== null && _content$match !== void 0 ? _content$match : [];
}
var Directives = class {
  constructor() {
    _defineProperty(this, "escapeToken", DEFAULT_ESCAPE_TOKEN);
    _defineProperty(this, "continuation", this.buildContinuationRegex(DEFAULT_ESCAPE_TOKEN));
    _defineProperty(this, "done", false);
    _defineProperty(this, "seen", /* @__PURE__ */ new Set());
  }
  /** Returns `true` when the line was a parser directive. */
  possibleParserDirective(line) {
    if (this.done) return false;
    const match = DIRECTIVE.exec(line);
    if (!match) {
      this.done = true;
      return false;
    }
    const key = match[1].toLowerCase();
    if (!VALID_DIRECTIVES.has(key)) {
      this.done = true;
      return false;
    }
    if (this.seen.has(key)) throw new Error(`only one ${key} parser directive can be used`);
    this.seen.add(key);
    if (key === "escape") this.setEscapeToken(match[2]);
    return true;
  }
  trimContinuation(line) {
    if (this.continuation.test(line)) return {
      line: line.replace(this.continuation, "$1"),
      isEndOfLine: false
    };
    return {
      line,
      isEndOfLine: true
    };
  }
  setEscapeToken(token) {
    if (token !== "`" && token !== "\\") throw new Error(`invalid escape token '${token}' does not match \` or \\`);
    this.escapeToken = token;
    this.continuation = this.buildContinuationRegex(token);
  }
  buildContinuationRegex(token) {
    const t = escapeRegExp(token);
    return new RegExp(`([^${t}])${t}[ \\t]*$|^${t}[ \\t]*$`);
  }
};
function parseString(rest) {
  return {
    args: rest === "" ? [] : [rest],
    json: false
  };
}
function parseIgnore() {
  return {
    args: [],
    json: false
  };
}
function parseStringsWhitespaceDelimited(rest) {
  if (rest === "") return {
    args: [],
    json: false
  };
  return {
    args: rest.split(WHITESPACE),
    json: false
  };
}
var NotJsonArrayError = class extends Error {
};
var NotStringArrayError = class extends Error {
};
function parseJSON(rest) {
  rest = trimLeadingWhitespace(rest);
  if (!rest.startsWith("[")) throw new NotJsonArrayError();
  let parsed;
  try {
    parsed = JSON.parse(rest);
  } catch (err) {
    throw new NotJsonArrayError();
  }
  if (!Array.isArray(parsed)) throw new NotJsonArrayError();
  for (const item of parsed) if (typeof item !== "string") throw new NotStringArrayError("Only strings are supported in JSON arrays");
  return parsed;
}
function parseMaybeJSON(rest) {
  if (rest === "") return {
    args: [],
    json: false
  };
  try {
    return {
      args: parseJSON(rest),
      json: true
    };
  } catch (err) {
    if (err instanceof NotStringArrayError) throw err;
    return {
      args: [rest],
      json: false
    };
  }
}
function parseHealthConfig(rest) {
  const chars = Array.from(rest);
  let sep = 0;
  while (sep < chars.length && !isSpace(chars[sep])) sep++;
  let next = sep;
  while (next < chars.length && isSpace(chars[next])) next++;
  if (sep === 0) return {
    args: [],
    json: false
  };
  const { args, json: json2 } = parseMaybeJSON(chars.slice(next).join(""));
  return {
    args: [chars.slice(0, sep).join(""), ...args],
    json: json2
  };
}
function parseMaybeJSONToList(rest) {
  try {
    return {
      args: parseJSON(rest),
      json: true
    };
  } catch (err) {
    if (err instanceof NotStringArrayError) throw err;
    return parseStringsWhitespaceDelimited(rest);
  }
}
function parseWords(rest, escapeToken) {
  const chars = Array.from(rest);
  const words = [];
  let phase = "spaces";
  let quote = "";
  let blankOK = false;
  let word = "";
  for (let pos = 0; pos <= chars.length; pos++) {
    const ch = chars[pos];
    if (phase === "spaces") {
      if (pos === chars.length) break;
      if (isSpace(ch)) continue;
      phase = "word";
    }
    if (pos === chars.length) {
      if (blankOK || word.length > 0) words.push(word);
      break;
    }
    if (phase === "word") {
      if (isSpace(ch)) {
        phase = "spaces";
        if (blankOK || word.length > 0) words.push(word);
        word = "";
        blankOK = false;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        blankOK = true;
        phase = "quote";
      }
      if (ch === escapeToken) {
        if (pos + 1 === chars.length) continue;
        word += ch;
        pos++;
        word += chars[pos];
        continue;
      }
      word += ch;
      continue;
    }
    if (ch === quote) phase = "word";
    if (ch === escapeToken && quote !== "'") {
      if (pos + 1 === chars.length) {
        phase = "word";
        continue;
      }
      word += ch;
      pos++;
      word += chars[pos];
      continue;
    }
    word += ch;
  }
  return words;
}
function parseMaybeJSONToWords(rest, escapeToken) {
  try {
    return {
      args: parseJSON(rest),
      json: true
    };
  } catch (err) {
    if (err instanceof NotStringArrayError) throw err;
    return {
      args: parseWords(rest, escapeToken),
      json: false
    };
  }
}
function parseNameOrNameVal(rest, escapeToken) {
  return {
    args: parseWords(rest, escapeToken),
    json: false
  };
}
function parseNameVal(key) {
  return (rest, escapeToken) => {
    const words = parseWords(rest, escapeToken);
    if (words.length === 0) return {
      args: [],
      json: false
    };
    if (!words[0].includes("=")) {
      const match = WHITESPACE.exec(rest);
      if (!match) throw new Error(`${key} must have two arguments`);
      return {
        args: [
          rest.slice(0, match.index),
          rest.slice(match.index + match[0].length),
          ""
        ],
        json: false
      };
    }
    const args = [];
    for (const word of words) {
      if (!word.includes("=")) throw new Error(`Syntax error - can't find = in "${word}". Must be of the form: name=value`);
      const index = word.indexOf("=");
      args.push(word.slice(0, index), word.slice(index + 1), "=");
    }
    return {
      args,
      json: false
    };
  };
}
var LINE_PARSERS = {
  ADD: parseMaybeJSONToWords,
  ARG: parseNameOrNameVal,
  CMD: parseMaybeJSON,
  COPY: parseMaybeJSONToWords,
  ENTRYPOINT: parseMaybeJSON,
  ENV: parseNameVal("ENV"),
  EXPOSE: parseStringsWhitespaceDelimited,
  FROM: parseStringsWhitespaceDelimited,
  HEALTHCHECK: parseHealthConfig,
  LABEL: parseNameVal("LABEL"),
  MAINTAINER: parseString,
  ONBUILD: parseIgnore,
  RUN: parseMaybeJSON,
  SHELL: parseMaybeJSON,
  STOPSIGNAL: parseString,
  USER: parseString,
  VOLUME: parseMaybeJSONToList,
  WORKDIR: parseString
};
function extractBuilderFlags(line, escapeToken) {
  const chars = Array.from(line);
  const flags = [];
  let phase = "spaces";
  let quote = "";
  let blankOK = false;
  let word = "";
  for (let pos = 0; pos <= chars.length; pos++) {
    const ch = chars[pos];
    if (phase === "spaces") {
      if (pos === chars.length) break;
      if (isSpace(ch)) continue;
      if (ch !== "-" || pos + 1 === chars.length || chars[pos + 1] !== "-") return {
        rest: chars.slice(pos).join(""),
        flags
      };
      phase = "word";
    }
    if (pos === chars.length) {
      if (word !== "--" && (blankOK || word.length > 0)) flags.push(word);
      break;
    }
    if (phase === "word") {
      if (isSpace(ch)) {
        phase = "spaces";
        if (word === "--") return {
          rest: chars.slice(pos).join(""),
          flags
        };
        if (blankOK || word.length > 0) flags.push(word);
        word = "";
        blankOK = false;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        blankOK = true;
        phase = "quote";
        continue;
      }
      if (ch === escapeToken) {
        if (pos + 1 === chars.length) continue;
        pos++;
        word += chars[pos];
        continue;
      }
      word += ch;
      continue;
    }
    if (ch === quote) {
      phase = "word";
      continue;
    }
    if (ch === escapeToken) {
      if (pos + 1 === chars.length) {
        phase = "word";
        continue;
      }
      pos++;
      word += chars[pos];
      continue;
    }
    word += ch;
  }
  return {
    rest: "",
    flags
  };
}
function splitCommand(line, escapeToken) {
  const trimmed = line.trim();
  const match = WHITESPACE.exec(trimmed);
  if (!match) return {
    command: trimmed,
    flags: [],
    rest: ""
  };
  const command = trimmed.slice(0, match.index);
  const { rest, flags } = extractBuilderFlags(trimmed.slice(match.index + match[0].length), escapeToken);
  return {
    command,
    flags,
    rest: rest.trim()
  };
}
var HEREDOC_SPACES = "	\n\f\r ";
function matchHeredocMarker(word) {
  let i = 0;
  while (i < word.length && word[i] >= "0" && word[i] <= "9") i++;
  if (!word.startsWith("<<", i)) return;
  const fileDescriptor = word.slice(0, i);
  i += 2;
  const chomp = word[i] === "-";
  if (chomp) i++;
  while (i < word.length && HEREDOC_SPACES.includes(word[i])) i++;
  const rest = word.slice(i);
  if (rest.includes("<")) return;
  return {
    fileDescriptor,
    chomp,
    rest
  };
}
function parseHeredoc(word) {
  const match = matchHeredocMarker(word);
  if (!match) return;
  const fileDescriptor = match.fileDescriptor === "" ? 0 : parseInt(match.fileDescriptor, 10);
  const { chomp, rest } = match;
  if (rest.length === 0) return;
  const words = new ShellLex("\\").processWords(rest);
  if (words.length !== 1) return;
  const wordsRaw = new ShellLex("\\", { rawQuotes: true }).processWords(rest);
  if (wordsRaw.length !== words.length) throw new Error(`internal lexing of heredoc produced inconsistent results: ${rest}`);
  const countQuotes = (s) => {
    var _s$match, _s$match2;
    return ((_s$match = s.match(/'/g)) !== null && _s$match !== void 0 ? _s$match : []).length + ((_s$match2 = s.match(/"/g)) !== null && _s$match2 !== void 0 ? _s$match2 : []).length;
  };
  const expand = countQuotes(words[0]) === countQuotes(wordsRaw[0]);
  return {
    name: words[0],
    content: "",
    chomp,
    expand,
    fileDescriptor
  };
}
function heredocsFromLine(line) {
  let words;
  try {
    words = new ShellLex("\\", {
      rawQuotes: true,
      rawEscapes: true
    }).processWords(line);
  } catch (_unused) {
    return [];
  }
  const heredocs = [];
  for (const word of words) {
    const heredoc = parseHeredoc(word);
    if (heredoc) heredocs.push(heredoc);
  }
  return heredocs;
}
function chompHeredocContent(content) {
  return content.replace(/^\t+/gm, "");
}
function parseDockerfileAst(content) {
  const directives = new Directives();
  const lines = splitLines(content.replace(/^\uFEFF/, ""));
  const instructions = [];
  const warnings = [];
  let currentLine = 0;
  let index = 0;
  const processLine = (raw, stripLeftWhitespace) => {
    let line = trimNewline(raw);
    if (stripLeftWhitespace) line = trimLeadingWhitespace(line);
    withLine(currentLine + 1, () => directives.possibleParserDirective(line));
    return isComment(line) ? "" : line;
  };
  while (index < lines.length) {
    const raw = lines[index++];
    let line = processLine(raw, true);
    currentLine++;
    const startLine = currentLine;
    const first = directives.trimContinuation(line);
    line = first.line;
    let isEndOfLine = first.isEndOfLine;
    if (isEndOfLine && line.length === 0) continue;
    let hasEmptyContinuationLine = false;
    while (!isEndOfLine && index < lines.length) {
      const continuationRaw = lines[index++];
      const continuation = processLine(continuationRaw, false);
      currentLine++;
      if (isComment(continuationRaw)) continue;
      if (trimLeadingWhitespace(trimNewline(continuationRaw)).length === 0) {
        hasEmptyContinuationLine = true;
        continue;
      }
      const trimmed = directives.trimContinuation(continuation);
      isEndOfLine = trimmed.isEndOfLine;
      line += trimmed.line;
    }
    if (hasEmptyContinuationLine) warnings.push({
      message: `Empty continuation line found in: ${line}`,
      line: currentLine
    });
    const { command, flags, rest } = splitCommand(line, directives.escapeToken);
    const name = command.toUpperCase();
    const lineParser = LINE_PARSERS[name];
    if (!lineParser) throw new DockerfileSyntaxError(`unknown instruction: ${command}`, startLine);
    const parsed = withLine(startLine, () => lineParser(rest, directives.escapeToken));
    const instruction = {
      name,
      original: line,
      flags,
      args: parsed.args,
      json: parsed.json,
      heredocs: [],
      startLine,
      endLine: currentLine
    };
    if (HEREDOC_INSTRUCTIONS.has(name) && !parsed.json && line.includes("<<")) {
      const heredocs = withLine(startLine, () => heredocsFromLine(line));
      for (const heredoc of heredocs) {
        let terminated = false;
        while (index < lines.length) {
          const heredocLine = lines[index++];
          currentLine++;
          let possibleTerminator = trimNewline(heredocLine);
          if (heredoc.chomp) possibleTerminator = possibleTerminator.replace(/^\t+/, "");
          if (possibleTerminator === heredoc.name) {
            terminated = true;
            break;
          }
          heredoc.content += heredocLine;
        }
        if (!terminated) throw new DockerfileSyntaxError("unterminated heredoc", startLine);
        instruction.heredocs.push(heredoc);
      }
      instruction.endLine = currentLine;
    }
    instructions.push(instruction);
  }
  return {
    instructions,
    escapeToken: directives.escapeToken,
    warnings
  };
}
var LITERAL_REGEX_CHARS = /* @__PURE__ */ new Set([
  ".",
  "+",
  "(",
  ")",
  "|",
  "{",
  "}",
  "$",
  "^"
]);
var WILDCARD_CHARS = /[*?[\\]/;
function escapeRegex(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
var CLASS_ESCAPES = /* @__PURE__ */ new Set("dDwWfnrtv");
var CLASS_WHITESPACE_ESCAPES = {
  s: "\\t-\\r ",
  S: "\\u{0}-\\u{8}\\u{e}-\\u{1f}\\u{21}-\\u{10ffff}"
};
var CLASS_CONTROL_ESCAPES = {
  a: "\\x07",
  b: "\\x08"
};
var CLASS_HEX_ESCAPE_LENGTHS = {
  x: 2,
  u: 4,
  U: 8
};
var CLASS_SYNTAX_CHARS = /* @__PURE__ */ new Set("^$\\.*+?()[]{}|/-");
function translateClass(body, backslashIsEscape, unicodeWhitespace = false) {
  let cls = "";
  let i = 0;
  while (i < body.length) {
    const ch = body[i++];
    if (ch !== "\\") cls += ch;
    else if (!backslashIsEscape || i >= body.length) cls += "\\\\";
    else {
      const next = body[i++];
      if (CLASS_ESCAPES.has(next)) cls += "\\" + next;
      else if (next in CLASS_WHITESPACE_ESCAPES) cls += unicodeWhitespace ? "\\" + next : CLASS_WHITESPACE_ESCAPES[next];
      else if (next in CLASS_CONTROL_ESCAPES) cls += CLASS_CONTROL_ESCAPES[next];
      else if (next in CLASS_HEX_ESCAPE_LENGTHS) {
        const length = CLASS_HEX_ESCAPE_LENGTHS[next];
        const hex = body.slice(i, i + length);
        if (hex.length < length || !/^[0-9a-fA-F]+$/.test(hex)) throw new Error(`incomplete escape \\${next}${hex}`);
        const code = parseInt(hex, 16);
        if (code > 1114111) throw new Error(`bad escape \\${next}${hex}`);
        cls += `\\u{${code.toString(16)}}`;
        i += length;
      } else if (/[0-7]/.test(next)) {
        var _body$i;
        let octal = next;
        while (octal.length < 3 && /[0-7]/.test((_body$i = body[i]) !== null && _body$i !== void 0 ? _body$i : "")) octal += body[i++];
        const code = parseInt(octal, 8);
        if (code > 255) throw new Error(`octal escape value \\${octal} outside of range 0-0o377`);
        cls += `\\u{${code.toString(16)}}`;
      } else if (/[A-Za-z0-9]/.test(next)) throw new Error(`bad escape \\${next}`);
      else cls += CLASS_SYNTAX_CHARS.has(next) ? "\\" + next : next;
    }
  }
  if (!unicodeWhitespace) new RegExp("[" + translateClass(body, backslashIsEscape, true) + "]", "u");
  return cls;
}
function cleanPath(p) {
  const rooted = p.startsWith("/");
  const out = [];
  for (const segment of p.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!rooted) out.push("..");
      continue;
    }
    out.push(segment);
  }
  const cleaned = (rooted ? "/" : "") + out.join("/");
  return cleaned === "" ? "." : cleaned;
}
var BAD_PATTERN = "syntax error in pattern";
function classChar(pattern, i, backslashIsEscape) {
  const n = pattern.length;
  if (i >= n || pattern[i] === "-" || pattern[i] === "]") throw new Error(BAD_PATTERN);
  if (pattern[i] === "\\" && backslashIsEscape) {
    i++;
    if (i >= n) throw new Error(BAD_PATTERN);
  }
  i += pattern.codePointAt(i) > 65535 ? 2 : 1;
  if (i >= n) throw new Error(BAD_PATTERN);
  return i;
}
function validatePattern(pattern, backslashIsEscape) {
  const n = pattern.length;
  let i = 0;
  while (i < n) {
    const ch = pattern[i++];
    if (ch === "\\" && backslashIsEscape) {
      if (i >= n) throw new Error(BAD_PATTERN);
      i++;
    } else if (ch === "[") {
      if (pattern[i] === "^") i++;
      let ranges = 0;
      while (!(ranges > 0 && pattern[i] === "]")) {
        i = classChar(pattern, i, backslashIsEscape);
        if (pattern[i] === "-") i = classChar(pattern, i + 1, backslashIsEscape);
        ranges++;
      }
      i++;
    }
  }
}
function compile(pattern, backslashIsEscape) {
  validatePattern(pattern, backslashIsEscape);
  let regex = "^";
  let matchType = "exact";
  const n = pattern.length;
  let i = 0;
  while (i < n) {
    const first = i === 0;
    const ch = pattern[i++];
    if (ch === "*") {
      if (pattern[i] === "*") {
        i++;
        if (pattern[i] === "/") i++;
        if (i >= n) {
          regex += ".*";
          matchType = matchType === "exact" ? "prefix" : "regex";
        } else {
          regex += "(.*/)?";
          matchType = "regex";
        }
        if (first) matchType = "suffix";
      } else {
        regex += "[^/]*";
        matchType = "regex";
      }
    } else if (ch === "?") {
      regex += "[^/]";
      matchType = "regex";
    } else if (ch === "[") {
      let j = i;
      if (pattern[j] === "^") j++;
      while (j < n && pattern[j] !== "]") {
        if (pattern[j] === "\\" && backslashIsEscape) j++;
        j++;
      }
      regex += "[" + translateClass(pattern.slice(i, Math.min(j, n)), backslashIsEscape) + (j < n ? "]" : "");
      i = j + 1;
      matchType = "regex";
    } else if (ch === "]") {
      regex += "\\]";
      matchType = "regex";
    } else if (LITERAL_REGEX_CHARS.has(ch)) regex += "\\" + ch;
    else if (ch === "\\" && backslashIsEscape) {
      if (i < n) {
        regex += escapeRegex(pattern[i++]);
        matchType = "regex";
      } else regex += "\\\\";
    } else regex += ch;
  }
  switch (matchType) {
    case "exact":
      return (p) => p === pattern;
    case "prefix": {
      const prefix = pattern.slice(0, -2);
      return (p) => p.startsWith(prefix);
    }
    case "suffix": {
      const suffix = pattern.slice(2);
      return (p) => p.endsWith(suffix) || suffix[0] === "/" && p === suffix.slice(1);
    }
    case "regex": {
      const re = new RegExp(regex + "$", "u");
      return (p) => re.test(p);
    }
  }
}
var PatternMatcher = class {
  constructor(patterns, options = {}) {
    var _options$backslashIsS;
    _defineProperty(this, "compiled", []);
    _defineProperty(this, "backslashIsSeparator", void 0);
    _defineProperty(this, "patterns", []);
    const backslashIsSeparator = (_options$backslashIsS = options.backslashIsSeparator) !== null && _options$backslashIsS !== void 0 ? _options$backslashIsS : false;
    this.backslashIsSeparator = backslashIsSeparator;
    for (const original of patterns) {
      if (original.startsWith("#")) continue;
      let pattern = original.trim();
      if (!pattern) continue;
      const exclusion = pattern.startsWith("!");
      if (exclusion) {
        pattern = pattern.slice(1).trim();
        if (!pattern) throw new Error(`Invalid ignore pattern '${original}': illegal exclusion pattern`);
      }
      if (backslashIsSeparator) pattern = pattern.replace(/\\/g, "/");
      pattern = cleanPath(pattern);
      if (pattern.length > 1 && pattern.startsWith("/")) pattern = pattern.slice(1);
      let match;
      try {
        match = compile(pattern, !backslashIsSeparator);
      } catch (err) {
        throw new Error(`Invalid ignore pattern '${original}': ${err.message}`);
      }
      this.compiled.push({
        exclusion,
        dirs: pattern.split("/"),
        match
      });
      this.patterns.push((exclusion ? "!" : "") + pattern);
    }
  }
  toSlash(p) {
    return this.backslashIsSeparator ? p.replace(/\\/g, "/") : p;
  }
  /**
  * Whether the path is excluded. Like BuildKit, the patterns are evaluated
  * on each parent directory first, and a pattern that matched a parent
  * directory also matches the paths under it.
  *
  * @param p Slash-separated path relative to the context root
  * @returns True if the path is excluded
  */
  matches(p) {
    const segments = this.toSlash(p).split("/");
    let parentMatched = [];
    let matched = false;
    for (let depth = 1; depth <= segments.length; depth++) {
      const current = segments.slice(0, depth).join("/");
      matched = false;
      parentMatched = this.compiled.map((pattern, i) => {
        var _parentMatched$i;
        let match = (_parentMatched$i = parentMatched[i]) !== null && _parentMatched$i !== void 0 ? _parentMatched$i : false;
        if (!match) {
          if (pattern.exclusion !== matched) return false;
          match = pattern.match(current);
        }
        if (match) matched = !pattern.exclusion;
        return match;
      });
    }
    return matched;
  }
  /**
  * Whether a `!` pattern could re-include a path under the directory,
  * in which case an excluded directory must still be walked.
  *
  * @param dirPath Slash-separated directory path relative to the context root
  * @returns True if a path under the directory could be re-included
  */
  mayMatchUnder(dirPath) {
    const dirSegments = this.toSlash(dirPath).split("/");
    return this.compiled.some((pattern) => pattern.exclusion && patternMayMatchUnder(pattern, dirSegments));
  }
};
function patternMayMatchUnder(pattern, dirSegments) {
  for (let i = 0; i < dirSegments.length; i++) {
    if (i >= pattern.dirs.length) return false;
    const segment = pattern.dirs[i];
    if (segment.includes("**")) return true;
    if (!WILDCARD_CHARS.test(segment) && segment !== dirSegments[i]) return false;
  }
  return pattern.dirs.length > dirSegments.length;
}

// node_modules/e2b/dist/index.mjs
var version = "2.68.0";
function _typeof2(o) {
  "@babel/helpers - typeof";
  return _typeof2 = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof2(o);
}
function toPrimitive2(t, r) {
  if ("object" != _typeof2(t) || !t) return t;
  var e = t[Symbol.toPrimitive];
  if (void 0 !== e) {
    var i = e.call(t, r || "default");
    if ("object" != _typeof2(i)) return i;
    throw new TypeError("@@toPrimitive must return a primitive value.");
  }
  return ("string" === r ? String : Number)(t);
}
function toPropertyKey2(t) {
  var i = toPrimitive2(t, "string");
  return "symbol" == _typeof2(i) ? i : i + "";
}
function _defineProperty2(e, r, t) {
  return (r = toPropertyKey2(r)) in e ? Object.defineProperty(e, r, {
    value: t,
    enumerable: true,
    configurable: true,
    writable: true
  }) : e[r] = t, e;
}
var SANDBOX_NOT_FOUND_MESSAGE = "was not found";
var SANDBOX_PORT_NOT_OPEN_MESSAGE = "port is not open";
function isSandboxNotFoundMessage(message) {
  return message.includes(SANDBOX_NOT_FOUND_MESSAGE);
}
function isSandboxPortNotOpenMessage(message) {
  return message.includes(SANDBOX_PORT_NOT_OPEN_MESSAGE);
}
function formatSandboxUnavailableError(message) {
  if (isSandboxNotFoundMessage(message)) return new SandboxNotRunningError(`${message}: The sandbox was killed or reached its timeout. You can modify the sandbox timeout by passing 'timeoutMs' when starting the sandbox or calling '.setTimeout' on the sandbox with the desired timeout.`);
  if (isSandboxPortNotOpenMessage(message)) return new SandboxUnreachableError(`${message}: The sandbox is running but envd inside it could not be reached (e.g. its network is down). Check the sandbox state with 'Sandbox.getInfo()'.`);
  return new SandboxUnreachableError(`${message}: The sandbox could not be reached and its state is unknown \u2014 it may have been killed or reached its timeout, or the connection to it was lost. Check the sandbox state with 'Sandbox.getInfo()'.`);
}
var SandboxError = class extends Error {
  constructor(message) {
    super(message);
    _defineProperty2(
      this,
      /**
      * HTTP status of the API response that produced this error, when there was one.
      */
      "statusCode",
      void 0
    );
    this.name = "SandboxError";
  }
};
var TimeoutError = class extends SandboxError {
  constructor(message) {
    super(message);
    this.name = "TimeoutError";
  }
};
var InvalidArgumentError = class extends SandboxError {
  constructor(message, stackTrace) {
    super(message);
    this.name = "InvalidArgumentError";
    if (stackTrace) this.stack = stackTrace;
  }
};
var NotEnoughSpaceError = class extends SandboxError {
  constructor(message) {
    super(message);
    this.name = "NotEnoughSpaceError";
  }
};
var NotFoundError = class extends SandboxError {
  constructor(message) {
    super(message);
    this.name = "NotFoundError";
  }
};
var FileNotFoundError = class extends NotFoundError {
  constructor(message) {
    super(message);
    this.name = "FileNotFoundError";
  }
};
var SandboxNotFoundError = class extends NotFoundError {
  constructor(message) {
    super(message);
    this.name = "SandboxNotFoundError";
  }
};
var SandboxNotRunningError = class extends TimeoutError {
  constructor(message, options) {
    super(message);
    this.name = "SandboxNotRunningError";
    if ((options === null || options === void 0 ? void 0 : options.cause) !== void 0) this.cause = options.cause;
  }
};
var SandboxUnreachableError = class extends TimeoutError {
  constructor(message, options) {
    super(message);
    this.name = "SandboxUnreachableError";
    if ((options === null || options === void 0 ? void 0 : options.cause) !== void 0) this.cause = options.cause;
  }
};
var AuthenticationError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthenticationError";
  }
};
var GitAuthError = class extends AuthenticationError {
  constructor(message) {
    super(message);
    this.name = "GitAuthError";
  }
};
var GitUpstreamError = class extends SandboxError {
  constructor(message) {
    super(message);
    this.name = "GitUpstreamError";
  }
};
var TemplateError = class extends SandboxError {
  constructor(message, stackTrace) {
    super(message);
    this.name = "TemplateError";
    if (stackTrace) this.stack = stackTrace;
  }
};
var TemplateNotFoundError = class extends TemplateError {
  constructor(message) {
    super(message);
    this.name = "TemplateNotFoundError";
    this.statusCode = 404;
  }
};
var RateLimitError = class extends SandboxError {
  constructor(message) {
    super(message);
    this.name = "RateLimitError";
    this.statusCode = 429;
  }
};
var ServiceBusyError = class extends Error {
  constructor(message) {
    super(message);
    _defineProperty2(this, "statusCode", 503);
    this.name = "ServiceBusyError";
  }
};
var GuestUnresponsiveError = class extends SandboxError {
  constructor(message) {
    super(message);
    this.name = "GuestUnresponsiveError";
    this.statusCode = 409;
  }
};
_defineProperty2(GuestUnresponsiveError, "code", "sandbox_snapshot_guest_agent_unresponsive");
var BuildError = class extends Error {
  constructor(message, stackTrace) {
    super(message);
    this.name = "BuildError";
    if (stackTrace) this.stack = stackTrace;
  }
};
var FileUploadError = class extends BuildError {
  constructor(message, stackTrace) {
    super(message, stackTrace);
    this.name = "FileUploadError";
  }
};
function isObject2(value) {
  return typeof value === "object" && value !== null;
}
function platformTag(value) {
  return Object.prototype.toString.call(value).slice(8, -1);
}
function isRequestLike(value) {
  return value instanceof Request || isObject2(value) && typeof value.url === "string" && typeof value.method === "string" && typeof value.clone === "function";
}
function isBlobLike(value) {
  if (value instanceof Blob) return true;
  if (!isObject2(value)) return false;
  const tag = platformTag(value);
  return (tag === "Blob" || tag === "File") && typeof value.arrayBuffer === "function";
}
function isReadableStreamLike(value) {
  return value instanceof ReadableStream || isObject2(value) && typeof value.getReader === "function" && typeof value.tee === "function" && typeof value.cancel === "function";
}
function isAsyncIterable(value) {
  return isObject2(value) && typeof value[Symbol.asyncIterator] === "function";
}
function getRuntime() {
  var _navigator, _process;
  if (globalThis.Bun) return {
    runtime: "bun",
    version: globalThis.Bun.version
  };
  if (globalThis.Deno) return {
    runtime: "deno",
    version: globalThis.Deno.version.deno
  };
  if (typeof EdgeRuntime === "string") return {
    runtime: "vercel-edge",
    version: "unknown"
  };
  if (((_navigator = globalThis.navigator) === null || _navigator === void 0 ? void 0 : _navigator.userAgent) === "Cloudflare-Workers") return {
    runtime: "cloudflare-worker",
    version: "unknown"
  };
  if (((_process = globalThis.process) === null || _process === void 0 || (_process = _process.release) === null || _process === void 0 ? void 0 : _process.name) === "node") return {
    runtime: "node",
    version: import_platform.default.version || "unknown"
  };
  if (typeof window !== "undefined") return {
    runtime: "browser",
    version: import_platform.default.version || "unknown"
  };
  return {
    runtime: "unknown",
    version: "unknown"
  };
}
var { runtime, version: runtimeVersion } = getRuntime();
async function sha256(data) {
  const dataBuffer = new TextEncoder().encode(data);
  const hashBuffer = await crypto.subtle.digest("SHA-256", dataBuffer);
  const hashArray = new Uint8Array(hashBuffer);
  return btoa(String.fromCharCode(...hashArray));
}
function timeoutToSeconds(timeout) {
  return Math.ceil(timeout / 1e3);
}
async function dynamicImport(module) {
  if (runtime === "browser") throw new Error("Browser runtime is not supported for dynamic import");
  return await import(
    /* webpackIgnore: true */
    /* @vite-ignore */
    module
  );
}
function ansiRegex({ onlyFirst = false } = {}) {
  return new RegExp(`(?:\\u001B[\\]PX^_][\\s\\S]*?(?:\\u0007|\\u001B\\u005C|\\u009C))|[\\u001B\\u009B][[\\]()#;?]*(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]`, onlyFirst ? void 0 : "g");
}
function stripAnsi(text) {
  return text.replace(ansiRegex(), "");
}
function platformStreamClass() {
  try {
    var _Blob$stream, _Blob;
    const stream2 = (_Blob$stream = (_Blob = new Blob()).stream) === null || _Blob$stream === void 0 ? void 0 : _Blob$stream.call(_Blob);
    if (stream2) return stream2.constructor;
  } catch (_unused) {
  }
  return ReadableStream;
}
function toNativeStream(stream2) {
  const PlatformStream = platformStreamClass();
  if (stream2 instanceof PlatformStream) return stream2;
  const reader = stream2.getReader();
  return new PlatformStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}
function toDispatchableStream(stream2) {
  return stream2 instanceof platformStreamClass() || Symbol.asyncIterator in stream2 ? stream2 : toNativeStream(stream2);
}
function isStreamableData(data) {
  return isReadableStreamLike(data) || isAsyncIterable(data);
}
function checkChunk(chunk) {
  var _chunk$constructor$na, _chunk$constructor;
  if (chunk instanceof Uint8Array || ArrayBuffer.isView(chunk) && Object.prototype.toString.call(chunk) === "[object Uint8Array]") return new Uint8Array(chunk);
  throw new InvalidArgumentError(`AsyncIterable upload data must yield Uint8Array chunks, got ${chunk === null ? "null" : typeof chunk === "object" ? (_chunk$constructor$na = (_chunk$constructor = chunk.constructor) === null || _chunk$constructor === void 0 ? void 0 : _chunk$constructor.name) !== null && _chunk$constructor$na !== void 0 ? _chunk$constructor$na : "object" : typeof chunk}`);
}
function asyncIterableToStream(iterable, onInvalidChunk) {
  const iterator = iterable[Symbol.asyncIterator]();
  return new (platformStreamClass())({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) {
        controller.close();
        return;
      }
      let chunk;
      try {
        chunk = checkChunk(value);
      } catch (err) {
        var _iterator$return;
        await ((_iterator$return = iterator.return) === null || _iterator$return === void 0 ? void 0 : _iterator$return.call(iterator).catch(() => {
        }));
        onInvalidChunk(err);
        throw err;
      }
      controller.enqueue(chunk);
    },
    async cancel(reason) {
      var _iterator$return2;
      await ((_iterator$return2 = iterator.return) === null || _iterator$return2 === void 0 ? void 0 : _iterator$return2.call(iterator, reason));
    }
  });
}
async function toBlob(data) {
  if (data instanceof Blob) return data;
  if (isBlobLike(data)) return new Blob([await data.arrayBuffer()], { type: data.type });
  return new Blob([data]);
}
var UNSAFE_SHELL_CHAR = /[^\w@%+=:,./-]/;
function shellQuote(s) {
  if (s === "") return "''";
  if (!UNSAFE_SHELL_CHAR.test(s)) return s;
  return "'" + s.replace(/'/g, `'"'"'`) + "'";
}
function supportsRequestStreams() {
  let duplexAccessed = false;
  const PlatformStream = platformStreamClass();
  const hasContentType = new Request("https://e2b.invalid", {
    body: new PlatformStream(),
    method: "POST",
    get duplex() {
      duplexAccessed = true;
      return "half";
    }
  }).headers.has("Content-Type");
  return duplexAccessed && !hasContentType;
}
async function toUploadBody(data, gzip) {
  if (isStreamableData(data)) {
    if (runtime === "browser" && !supportsRequestStreams()) throw new InvalidArgumentError("This browser can't stream request bodies, and stream data is never buffered. Pass the data as a `Blob` instead, e.g. `await new Response(stream).blob()`.");
    let sourceError;
    const stream2 = isAsyncIterable(data) && !isReadableStreamLike(data) ? asyncIterableToStream(data, (err) => {
      sourceError = err;
    }) : gzip || runtime === "browser" ? toNativeStream(data) : toDispatchableStream(data);
    return {
      body: gzip ? stream2.pipeThrough(new CompressionStream("gzip")) : stream2,
      streamed: true,
      sourceError: () => sourceError
    };
  }
  const noSourceError = () => void 0;
  if (gzip) {
    const compressed = (await toBlob(data)).stream().pipeThrough(new CompressionStream("gzip"));
    return runtime === "browser" ? {
      body: await new Response(compressed).blob(),
      streamed: false,
      sourceError: noSourceError
    } : {
      body: compressed,
      streamed: true,
      sourceError: noSourceError
    };
  }
  return {
    body: await toBlob(data),
    streamed: false,
    sourceError: noSourceError
  };
}
var READ_FORMATS = [
  "text",
  "bytes",
  "blob",
  "stream"
];
function assertReadFormat(format) {
  if (!READ_FORMATS.includes(format)) throw new InvalidArgumentError(`format must be one of ${READ_FORMATS.join(", ")}.`);
}
var _platform$os;
var defaultHeaders = {
  browser: typeof window !== "undefined" && import_platform.default.name || "unknown",
  lang: "js",
  lang_version: runtimeVersion,
  package_version: version,
  publisher: "e2b",
  sdk_runtime: runtime,
  system: ((_platform$os = import_platform.default.os) === null || _platform$os === void 0 ? void 0 : _platform$os.family) || "unknown"
};
function getEnvVar(name) {
  if (runtime === "deno") return Deno.env.get(name);
  if (typeof process === "undefined") return "";
  return process.env[name];
}
function parseIntEnv(name, defaultValue) {
  const raw = getEnvVar(name);
  if (!raw) return defaultValue;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${name}=${JSON.stringify(raw)}: expected an integer.`);
  return parsed;
}
function parsePositiveIntEnv(name, defaultValue) {
  const parsed = parseIntEnv(name, defaultValue);
  if (parsed < 1) throw new Error(`Invalid ${name}=${parsed}: expected a positive integer.`);
  return parsed;
}
var MAX_RETRY_AFTER_SECONDS = 2147483;
var MAX_RETRY_WAIT_WITHOUT_TIMEOUT_MS = 6e4;
var BACKOFF_BASE_MS = 100;
var BACKOFF_MAX_MS = 1e4;
var BACKOFF_JITTER_MIN = 0.5;
var RETRYABLE_STATUSES = /* @__PURE__ */ new Set([
  429,
  502,
  503,
  504
]);
var CONNECTION_ERROR_CODES = /* @__PURE__ */ new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ConnectionRefused"
]);
var CONNECTION_ERROR_SYSCALLS = /* @__PURE__ */ new Set(["connect", "getaddrinfo"]);
var DENO_CONNECTION_ERROR = /client error \(Connect\)/;
var OPAQUE_NETWORK_ERROR = /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)$/;
function resolveRetries(retries) {
  if (!Number.isInteger(retries) || retries < 0) throw new InvalidArgumentError(`Invalid retries=${retries}: expected a non-negative integer.`);
  return retries;
}
var IDEMPOTENCY_KEY_PATTERN = /^[a-z0-9-]{1,255}$/;
function resolveIdempotencyKey(key) {
  if (key === void 0) return void 0;
  if (key.length < 1 || key.length > 255) throw new InvalidArgumentError(`Invalid idempotencyKey: expected 1-255 characters, got ${key.length}.`);
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) throw new InvalidArgumentError("Invalid idempotencyKey: only lowercase letters, digits and hyphens are allowed.");
  return key;
}
function parseRetryAfter(value) {
  if (!value) return void 0;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return void 0;
  const delay = Number(trimmed);
  return Number.isSafeInteger(delay) && delay <= MAX_RETRY_AFTER_SECONDS ? delay : void 0;
}
function isConnectionError(error, depth = 0) {
  if (!(error instanceof Error) || depth > 4) return false;
  const { code, syscall } = error;
  if (typeof code === "string" && CONNECTION_ERROR_CODES.has(code)) return true;
  if (typeof syscall === "string" && CONNECTION_ERROR_SYSCALLS.has(syscall)) return true;
  if (DENO_CONNECTION_ERROR.test(error.message)) return true;
  if (error instanceof AggregateError) return error.errors.some((member) => isConnectionError(member, depth + 1));
  return isConnectionError(error.cause, depth + 1);
}
function isNetworkError(error) {
  if (isConnectionError(error)) return true;
  return error instanceof Error && OPAQUE_NETWORK_ERROR.test(error.message);
}
function isRetryableFetchError(error) {
  if (error instanceof DOMException) return false;
  return isConnectionError(error);
}
function wait(delayMs, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function backoffMs(attempt, random) {
  const backoff = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
  return Math.floor(backoff * (BACKOFF_JITTER_MIN + random() * 0.5));
}
function retryDelayMs(response, attempt, random) {
  const shouldRetry = response.headers.get("Should-Retry");
  if (!(shouldRetry === null ? RETRYABLE_STATUSES.has(response.status) : shouldRetry.trim().toLowerCase() === "true")) return void 0;
  const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
  if (retryAfter !== void 0) return retryAfter * 1e3;
  return backoffMs(attempt, random);
}
function withRetry(fetchImpl, retries, requestTimeoutMs, dependencies = {}) {
  var _dependencies$monoton, _dependencies$sleep, _dependencies$random;
  const monotonic = (_dependencies$monoton = dependencies.monotonic) !== null && _dependencies$monoton !== void 0 ? _dependencies$monoton : (() => performance.now());
  const sleep = (_dependencies$sleep = dependencies.sleep) !== null && _dependencies$sleep !== void 0 ? _dependencies$sleep : wait;
  const random = (_dependencies$random = dependencies.random) !== null && _dependencies$random !== void 0 ? _dependencies$random : Math.random;
  return (async (input, init) => {
    if (retries === 0 || isReadableStreamLike(init === null || init === void 0 ? void 0 : init.body)) return fetchImpl(input, init);
    const request = input instanceof Request && init === void 0 ? input : new Request(input, init);
    const deadline = monotonic() + (requestTimeoutMs || MAX_RETRY_WAIT_WITHOUT_TIMEOUT_MS);
    for (let attempt = 0; ; attempt++) {
      var _response$body;
      let response;
      try {
        response = await fetchImpl(attempt === retries ? request : request.clone());
      } catch (error) {
        if (attempt === retries || request.signal.aborted || !isRetryableFetchError(error)) throw error;
        const delayMs2 = backoffMs(attempt, random);
        if (monotonic() + delayMs2 >= deadline) throw error;
        await sleep(delayMs2, request.signal);
        continue;
      }
      if (attempt === retries) return response;
      const delayMs = retryDelayMs(response, attempt, random);
      if (delayMs === void 0 || monotonic() + delayMs >= deadline) return response;
      (_response$body = response.body) === null || _response$body === void 0 || _response$body.cancel().catch(() => {
      });
      await sleep(delayMs, request.signal);
    }
  });
}
function ownKeys(e, r) {
  var t = Object.keys(e);
  if (Object.getOwnPropertySymbols) {
    var o = Object.getOwnPropertySymbols(e);
    r && (o = o.filter(function(r2) {
      return Object.getOwnPropertyDescriptor(e, r2).enumerable;
    })), t.push.apply(t, o);
  }
  return t;
}
function _objectSpread2(e) {
  for (var r = 1; r < arguments.length; r++) {
    var t = null != arguments[r] ? arguments[r] : {};
    r % 2 ? ownKeys(Object(t), true).forEach(function(r2) {
      _defineProperty2(e, r2, t[r2]);
    }) : Object.getOwnPropertyDescriptors ? Object.defineProperties(e, Object.getOwnPropertyDescriptors(t)) : ownKeys(Object(t)).forEach(function(r2) {
      Object.defineProperty(e, r2, Object.getOwnPropertyDescriptor(t, r2));
    });
  }
  return e;
}
var supportedDomains = [
  "e2b.app",
  "e2b.dev",
  "e2b.pro",
  "e2b-staging.dev",
  "e2b-tango.dev",
  "e2b-juliett.dev",
  "foxtrot-2.e2b.dev"
];
var REQUEST_TIMEOUT_MS = 6e4;
var STREAM_INPUT_TIMEOUT_MS = 6e4;
var KEEPALIVE_PING_HEADER = "Keepalive-Ping-Interval";
function resolveHttpVersion(httpVersion) {
  let source = "httpVersion";
  if (httpVersion === void 0) {
    source = "E2B_HTTP_VERSION";
    httpVersion = getEnvVar("E2B_HTTP_VERSION") || "2";
  }
  if (httpVersion !== "1.1" && httpVersion !== "2") throw new InvalidArgumentError(`${source} must be '1.1' or '2', got '${httpVersion}'`);
  return httpVersion;
}
function buildRequestSignal(requestTimeoutMs, userSignal) {
  const timeoutSignal = requestTimeoutMs ? AbortSignal.timeout(requestTimeoutMs) : void 0;
  if (timeoutSignal && userSignal) return AbortSignal.any([timeoutSignal, userSignal]);
  return timeoutSignal !== null && timeoutSignal !== void 0 ? timeoutSignal : userSignal;
}
function setupRequestController(requestTimeoutMs, userSignal) {
  const controller = new AbortController();
  const onUserAbort = () => abortWithReason(controller, userSignal === null || userSignal === void 0 ? void 0 : userSignal.reason);
  if (userSignal) {
    if (userSignal.aborted) abortWithReason(controller, userSignal.reason);
    else userSignal.addEventListener("abort", onUserAbort, { once: true });
  }
  let reqTimeout = requestTimeoutMs ? setTimeout(() => abortWithReason(controller, new DOMException(`Request handshake timed out after ${requestTimeoutMs}ms`, "TimeoutError")), requestTimeoutMs) : void 0;
  const clearStartTimeout = () => {
    if (reqTimeout) {
      clearTimeout(reqTimeout);
      reqTimeout = void 0;
    }
  };
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    userSignal === null || userSignal === void 0 || userSignal.removeEventListener("abort", onUserAbort);
    clearStartTimeout();
    controller.abort();
  };
  return {
    controller,
    clearStartTimeout,
    cleanup
  };
}
function createIdleAbort(controller, idleTimeoutMs, label) {
  let timer;
  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = void 0;
    }
  };
  const arm = () => {
    if (!idleTimeoutMs) return;
    clear();
    timer = setTimeout(() => abortWithReason(controller, new DOMException(`${label} idle for ${idleTimeoutMs}ms`, "TimeoutError")), idleTimeoutMs);
  };
  return {
    arm,
    clear
  };
}
function abortWithReason(controller, reason) {
  if (controller.signal.aborted) return;
  controller.__e2bAbortReason = reason;
  controller.abort(reason);
}
function wrapStreamWithConnectionCleanup(body, { clearStartTimeout, cleanup, controller, idleTimeoutMs }) {
  clearStartTimeout();
  if (!body) {
    cleanup();
    return new Blob([]).stream();
  }
  const reader = body.getReader();
  const idle = createIdleAbort(controller, idleTimeoutMs, "Stream");
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    idle.clear();
    cleanup();
  };
  return new ReadableStream({
    async pull(streamController) {
      idle.arm();
      try {
        const { done, value } = await reader.read();
        idle.clear();
        if (done) {
          release();
          streamController.close();
        } else streamController.enqueue(value);
      } catch (err) {
        release();
        streamController.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    }
  });
}
var ConnectionConfig = class ConnectionConfig2 {
  static buildUserAgent() {
    const userAgentParts = [`${ConnectionConfig2.sdkUserAgentPrefix}${version}`];
    if (ConnectionConfig2.integration) userAgentParts.push(ConnectionConfig2.integration);
    return userAgentParts.join(" ");
  }
  /**
  * Set the `User-Agent` on `headers`: an explicitly provided value always
  * wins; otherwise the SDK-built one, tagged with the current integration.
  *
  * An SDK-built value carried over from an earlier config (configs are
  * rebuilt via `new ConnectionConfig({ ...config })`) is recognized by its
  * prefix and rebuilt, so it stays in sync with the current integration.
  */
  static applyUserAgent(headers) {
    const userAgent = headers["User-Agent"];
    if (userAgent !== void 0 && !userAgent.startsWith(ConnectionConfig2.sdkUserAgentPrefix)) return;
    headers["User-Agent"] = ConnectionConfig2.buildUserAgent();
  }
  /**
  * Identify traffic from an integration wrapping the E2B SDK by appending
  * `integration` (e.g. `'e2b-code-interpreter/0.1.0'`) to the `User-Agent`
  * header of every request.
  *
  * Call once at startup, before any `ConnectionConfig` is constructed —
  * configs read the value at construction time. Pass `undefined` to clear.
  *
  * For packages that wrap the E2B SDK (framework integrations, plugins,
  * templates). It is left out of the SDK reference because applications
  * calling the SDK directly don't need it.
  *
  * @param integration `<name>/<version>` identifier appended to the `User-Agent` header, or `undefined` to clear it.
  *
  * @hidden
  * @hide
  */
  static setIntegration(integration) {
    ConnectionConfig2.integration = integration;
  }
  constructor(opts) {
    var _opts$debug, _opts$requestTimeoutM, _opts$retries, _opts$headers, _opts$apiHeaders;
    _defineProperty2(this, "debug", void 0);
    _defineProperty2(this, "domain", void 0);
    _defineProperty2(this, "apiUrl", void 0);
    _defineProperty2(this, "sandboxUrl", void 0);
    _defineProperty2(this, "logger", void 0);
    _defineProperty2(this, "requestTimeoutMs", void 0);
    _defineProperty2(this, "retries", void 0);
    _defineProperty2(this, "apiKey", void 0);
    _defineProperty2(this, "validateApiKey", void 0);
    _defineProperty2(this, "headers", void 0);
    _defineProperty2(this, "proxy", void 0);
    _defineProperty2(this, "httpVersion", void 0);
    this.apiKey = (opts === null || opts === void 0 ? void 0 : opts.apiKey) || ConnectionConfig2.apiKey;
    this.validateApiKey = opts === null || opts === void 0 ? void 0 : opts.validateApiKey;
    this.debug = (_opts$debug = opts === null || opts === void 0 ? void 0 : opts.debug) !== null && _opts$debug !== void 0 ? _opts$debug : ConnectionConfig2.debug;
    this.domain = (opts === null || opts === void 0 ? void 0 : opts.domain) || ConnectionConfig2.domain;
    this.requestTimeoutMs = (_opts$requestTimeoutM = opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs) !== null && _opts$requestTimeoutM !== void 0 ? _opts$requestTimeoutM : REQUEST_TIMEOUT_MS;
    this.retries = resolveRetries((_opts$retries = opts === null || opts === void 0 ? void 0 : opts.retries) !== null && _opts$retries !== void 0 ? _opts$retries : 3);
    this.logger = opts === null || opts === void 0 ? void 0 : opts.logger;
    this.headers = _objectSpread2(_objectSpread2({}, (_opts$headers = opts === null || opts === void 0 ? void 0 : opts.headers) !== null && _opts$headers !== void 0 ? _opts$headers : {}), (_opts$apiHeaders = opts === null || opts === void 0 ? void 0 : opts.apiHeaders) !== null && _opts$apiHeaders !== void 0 ? _opts$apiHeaders : {});
    ConnectionConfig2.applyUserAgent(this.headers);
    this.proxy = opts === null || opts === void 0 ? void 0 : opts.proxy;
    this.httpVersion = resolveHttpVersion(opts === null || opts === void 0 ? void 0 : opts.httpVersion);
    this.apiUrl = (opts === null || opts === void 0 ? void 0 : opts.apiUrl) || ConnectionConfig2.apiUrl || (this.debug ? "http://localhost:3000" : `https://api.${this.domain}`);
    this.sandboxUrl = (opts === null || opts === void 0 ? void 0 : opts.sandboxUrl) || ConnectionConfig2.sandboxUrl;
  }
  /**
  * Merge connection options bound to a class (e.g. by an `E2B` client) with
  * the per-call options. Per-call options win, then the bound options, then
  * the environment variables resolved by the `ConnectionConfig` constructor.
  *
  * Explicitly `undefined` per-call values are dropped so they fall back to the
  * bound options instead of clearing them.
  *
  * @internal
  * @hidden
  * @hide
  */
  static mergeOpts(boundOpts, opts) {
    if (!boundOpts) return opts;
    const merged = _objectSpread2({}, boundOpts);
    for (const [key, value] of Object.entries(opts !== null && opts !== void 0 ? opts : {})) if (value !== void 0) Object.defineProperty(merged, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true
    });
    return merged;
  }
  static get domain() {
    return getEnvVar("E2B_DOMAIN") || "e2b.app";
  }
  static get apiUrl() {
    return getEnvVar("E2B_API_URL");
  }
  static get sandboxUrl() {
    return getEnvVar("E2B_SANDBOX_URL");
  }
  static get debug() {
    return (getEnvVar("E2B_DEBUG") || "false").toLowerCase() === "true";
  }
  static get apiKey() {
    return getEnvVar("E2B_API_KEY");
  }
  getSignal(requestTimeoutMs, signal) {
    return buildRequestSignal(requestTimeoutMs !== null && requestTimeoutMs !== void 0 ? requestTimeoutMs : this.requestTimeoutMs, signal);
  }
  getSandboxUrl(sandboxId, opts) {
    var _opts$sandboxDomain;
    if (this.sandboxUrl) return this.sandboxUrl;
    if (this.debug) return `http://${this.getHost(sandboxId, opts.envdPort, opts.sandboxDomain)}`;
    const sandboxDomain = (_opts$sandboxDomain = opts.sandboxDomain) !== null && _opts$sandboxDomain !== void 0 ? _opts$sandboxDomain : this.domain;
    if (runtime !== "browser" && supportedDomains.includes(sandboxDomain)) return `https://sandbox.${sandboxDomain}`;
    return `https://${this.getHost(sandboxId, opts.envdPort, sandboxDomain)}`;
  }
  getSandboxDirectUrl(sandboxId, opts) {
    if (this.sandboxUrl) return this.sandboxUrl;
    if (this.debug) return `http://${this.getHost(sandboxId, opts.envdPort, opts.sandboxDomain)}`;
    return `https://${this.getHost(sandboxId, opts.envdPort, opts.sandboxDomain)}`;
  }
  getHost(sandboxId, port, sandboxDomain) {
    if (this.debug) return `localhost:${port}`;
    return `${port}-${sandboxId}.${sandboxDomain !== null && sandboxDomain !== void 0 ? sandboxDomain : this.domain}`;
  }
};
_defineProperty2(ConnectionConfig, "envdPort", 49983);
_defineProperty2(ConnectionConfig, "integration", void 0);
_defineProperty2(ConnectionConfig, "sdkUserAgentPrefix", "e2b-js-sdk/");
var ClientFactory = class {
  /**
  * Merge the connection options bound to this class with the per-call options,
  * with the per-call options taking precedence.
  *
  * @internal
  * @hidden
  * @hide
  */
  static resolveOpts(opts) {
    return ConnectionConfig.mergeOpts(this.boundOpts, opts);
  }
};
_defineProperty2(ClientFactory, "boundOpts", void 0);
var defaultUsername = "user";
var VERSION = /^v?(\d+(?:\.\d+){0,3})(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;
function parseVersion(version2) {
  var _match$;
  const match = VERSION.exec(version2);
  if (!match) throw new Error(`Invalid version: '${version2}'`);
  return {
    release: match[1].split("."),
    prerelease: (_match$ = match[2]) === null || _match$ === void 0 ? void 0 : _match$.split(".")
  };
}
function compareParts(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    var _a$i, _b$i;
    const partA = (_a$i = a[i]) !== null && _a$i !== void 0 ? _a$i : "0";
    const partB = (_b$i = b[i]) !== null && _b$i !== void 0 ? _b$i : "0";
    const numberA = /^\d+$/.test(partA) ? Number(partA) : void 0;
    const numberB = /^\d+$/.test(partB) ? Number(partB) : void 0;
    if (numberA !== void 0 && numberB !== void 0) {
      if (numberA !== numberB) return numberA > numberB ? 1 : -1;
    } else if (partA !== partB) return partA > partB ? 1 : -1;
  }
  return 0;
}
function compareVersions(a, b) {
  const versionA = parseVersion(a);
  const versionB = parseVersion(b);
  const release = compareParts(versionA.release, versionB.release);
  if (release !== 0) return release;
  if (versionA.prerelease && versionB.prerelease) return compareParts(versionA.prerelease, versionB.prerelease);
  if (versionA.prerelease || versionB.prerelease) return versionA.prerelease ? -1 : 1;
  return 0;
}
var POISONED_HTTP2_SESSION_RST = /NGHTTP2_(ENHANCE_YOUR_CALM|INTERNAL_ERROR)\b/;
function isPoisonedHTTP2SessionError(err) {
  if (!(err instanceof Error) || !(err.cause instanceof Error)) return false;
  const cause = err.cause;
  return cause.code === "ERR_HTTP2_STREAM_ERROR" && POISONED_HTTP2_SESSION_RST.test(cause.message);
}
var UNDICI_MIN_NODE = "22.19.0";
async function loadUndici(nodeVersion = (() => {
  var _globalThis$process;
  return (_globalThis$process = globalThis.process) === null || _globalThis$process === void 0 || (_globalThis$process = _globalThis$process.versions) === null || _globalThis$process === void 0 ? void 0 : _globalThis$process.node;
})()) {
  if (!nodeVersion || compareVersions(nodeVersion, UNDICI_MIN_NODE) < 0) return;
  try {
    return await dynamicImport("undici");
  } catch (_unused) {
    return;
  }
}
function lateBoundGlobalFetch() {
  return ((input, init) => globalThis.fetch(input, init));
}
function createRuntimeFetch(currentRuntime, build, options) {
  if (currentRuntime === "node") {
    let fetcherPromise;
    return (async (input, init) => {
      var _fetcherPromise;
      const promise = (_fetcherPromise = fetcherPromise) !== null && _fetcherPromise !== void 0 ? _fetcherPromise : fetcherPromise = build();
      let fetcher;
      try {
        fetcher = await promise;
      } catch (err) {
        if (fetcherPromise === promise) fetcherPromise = void 0;
        throw err;
      }
      return fetcher(input, init);
    });
  }
  const proxy = options === null || options === void 0 ? void 0 : options.proxy;
  if (!proxy) return lateBoundGlobalFetch();
  if (currentRuntime === "bun") return ((input, init) => globalThis.fetch(input, _objectSpread2(_objectSpread2({}, init), {}, { proxy })));
  throw new InvalidArgumentError(`The \`proxy\` option is not supported in the '${currentRuntime}' runtime; it is only supported in Node.js and Bun.`);
}
async function buildDispatchedFetch(options) {
  var _options$loadUndici, _options$httpVersion;
  const undici = await ((_options$loadUndici = options.loadUndici) !== null && _options$loadUndici !== void 0 ? _options$loadUndici : loadUndici)();
  if (!undici) {
    if (options.proxy) throw new InvalidArgumentError("The `proxy` option requires `undici` on Node.js (Node >= 22.19.0 with `undici` resolvable at runtime). If your app is bundled, mark `undici` as external so it can be loaded at runtime.");
    return lateBoundGlobalFetch();
  }
  const { Agent, ProxyAgent, fetch: undiciFetch } = undici;
  const agentOptions = {
    allowH2: ((_options$httpVersion = options.httpVersion) !== null && _options$httpVersion !== void 0 ? _options$httpVersion : "2") === "2",
    connections: options.connections
  };
  const createDispatcher = () => options.proxy ? new ProxyAgent(_objectSpread2(_objectSpread2({ uri: options.proxy }, agentOptions), {}, { proxyTunnel: true })) : new Agent(agentOptions);
  const fetchWithDispatcher = undiciFetch;
  let dispatcher = createDispatcher();
  return (async (input, init) => {
    const request = toUndiciRequestInput(input, init);
    const used = dispatcher;
    try {
      return await fetchWithDispatcher(request.input, _objectSpread2(_objectSpread2({}, request.init), {}, { dispatcher: used }));
    } catch (err) {
      if (used === dispatcher && isPoisonedHTTP2SessionError(err)) {
        dispatcher = createDispatcher();
        used.close().catch(() => {
        });
      }
      throw err;
    }
  });
}
function toUndiciRequestInput(input, init) {
  if (!isRequestLike(input)) return {
    input,
    init
  };
  const requestInit = _objectSpread2({
    body: isReadableStreamLike(input.body) ? toDispatchableStream(input.body) : input.body,
    cache: input.cache,
    credentials: input.credentials,
    headers: input.headers,
    integrity: input.integrity,
    keepalive: input.keepalive,
    method: input.method,
    mode: input.mode,
    redirect: input.redirect,
    referrer: input.referrer,
    referrerPolicy: input.referrerPolicy,
    signal: input.signal
  }, init);
  if (requestInit.body) requestInit.duplex = "half";
  return {
    input: input.url,
    init: requestInit
  };
}
var DEFAULT_API_CONNECTION_LIMIT = 100;
var apiFetchers = /* @__PURE__ */ new Map();
function createApiFetch({ proxy, httpVersion = "2" } = {}) {
  const key = `${httpVersion}:${proxy !== null && proxy !== void 0 ? proxy : ""}`;
  const cached = apiFetchers.get(key);
  if (cached) return cached;
  const apiFetch = createApiFetchForRuntime(runtime, {
    proxy,
    httpVersion
  });
  apiFetchers.set(key, apiFetch);
  return apiFetch;
}
function createApiFetchForRuntime(currentRuntime = runtime, options = {}) {
  return createRuntimeFetch(currentRuntime, () => {
    var _options$connectionLi;
    return buildDispatchedFetch({
      connections: (_options$connectionLi = options.connectionLimit) !== null && _options$connectionLi !== void 0 ? _options$connectionLi : getApiConnectionLimit(),
      proxy: options.proxy,
      httpVersion: options.httpVersion,
      loadUndici: options.loadUndici
    });
  }, { proxy: options.proxy });
}
function getApiConnectionLimit() {
  return parsePositiveIntEnv("E2B_API_CONNECTIONS", DEFAULT_API_CONNECTION_LIMIT);
}
function buildUrl(baseUrl, path2, params, explode) {
  var _params$query;
  const pathname = path2.replace(/\{([^{}]+)\}/g, (match, name) => {
    var _params$path;
    const value = params === null || params === void 0 || (_params$path = params.path) === null || _params$path === void 0 ? void 0 : _params$path[name];
    return value === void 0 || value === null ? match : encodeURIComponent(String(value));
  });
  const query = [];
  for (const [name, value] of Object.entries((_params$query = params === null || params === void 0 ? void 0 : params.query) !== null && _params$query !== void 0 ? _params$query : {})) {
    if (value === void 0 || value === null || Array.isArray(value) && value.length === 0) continue;
    const key = encodeURIComponent(name);
    if (!Array.isArray(value)) query.push(`${key}=${encodeURIComponent(String(value))}`);
    else if (explode) for (const v of value) query.push(`${key}=${encodeURIComponent(String(v))}`);
    else query.push(`${key}=${value.map((v) => encodeURIComponent(String(v))).join(",")}`);
  }
  let end = baseUrl.length;
  while (end > 0 && baseUrl[end - 1] === "/") end--;
  const url2 = baseUrl.slice(0, end) + pathname;
  return query.length ? `${url2}?${query.join("&")}` : url2;
}
function isJsonBody(body) {
  if (Array.isArray(body)) return true;
  if (typeof body !== "object" || body === null) return typeof body === "number" || typeof body === "boolean";
  if (Symbol.asyncIterator in body || typeof body.getReader === "function") return false;
  const proto2 = Object.getPrototypeOf(body);
  return proto2 === Object.prototype || proto2 === null;
}
function setHeaders(headers, values) {
  for (const [name, value] of Object.entries(values !== null && values !== void 0 ? values : {})) if (value !== void 0 && value !== null) headers.set(name, String(value));
}
function hasEmptyBody(response) {
  var _response$headers$get;
  return response.status === 204 || response.headers.get("Content-Length") === "0" && !((_response$headers$get = response.headers.get("Transfer-Encoding")) === null || _response$headers$get === void 0 ? void 0 : _response$headers$get.includes("chunked"));
}
async function readData(response, parseAs) {
  switch (parseAs) {
    case "stream":
      return response.body;
    case "json": {
      const text = await response.text();
      return text ? JSON.parse(text) : void 0;
    }
    default:
      return response[parseAs]();
  }
}
async function readError(response) {
  const text = await response.text();
  if (!text) return;
  try {
    return JSON.parse(text);
  } catch (_unused) {
    return text;
  }
}
function createHttpClient(opts) {
  var _opts$fetch;
  const baseFetch = (_opts$fetch = opts.fetch) !== null && _opts$fetch !== void 0 ? _opts$fetch : ((request2) => globalThis.fetch(request2));
  let middlewares = [];
  async function send(request2, fetch2, params) {
    const chain = middlewares;
    for (const m of chain) {
      var _m$onRequest;
      const result = await ((_m$onRequest = m.onRequest) === null || _m$onRequest === void 0 ? void 0 : _m$onRequest.call(m, _objectSpread2(_objectSpread2({}, params), {}, { request: request2 })));
      if (result instanceof Response) return result;
      if (result instanceof Request) request2 = result;
    }
    let response;
    try {
      response = await fetch2(request2);
    } catch (err) {
      let error = err;
      for (let i = chain.length - 1; i >= 0; i--) {
        var _chain$i$onError, _chain$i;
        const result = await ((_chain$i$onError = (_chain$i = chain[i]).onError) === null || _chain$i$onError === void 0 ? void 0 : _chain$i$onError.call(_chain$i, _objectSpread2(_objectSpread2({}, params), {}, {
          request: request2,
          error
        })));
        if (result instanceof Response) {
          response = result;
          break;
        }
        if (result instanceof Error) error = result;
      }
      if (!response) throw error;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      var _chain$i$onResponse, _chain$i2;
      const result = await ((_chain$i$onResponse = (_chain$i2 = chain[i]).onResponse) === null || _chain$i$onResponse === void 0 ? void 0 : _chain$i$onResponse.call(_chain$i2, _objectSpread2(_objectSpread2({}, params), {}, {
        request: request2,
        response
      })));
      if (result instanceof Response) response = result;
    }
    return response;
  }
  async function request(method2, path2, init = {}) {
    var _init$params, _ref, _init$querySerializer, _init$querySerializer2, _opts$querySerializer, _init$fetch, _init$params2;
    const headers = new Headers();
    let body;
    if (init.body !== void 0) {
      if (isJsonBody(init.body)) {
        headers.set("Content-Type", "application/json");
        body = JSON.stringify(init.body);
      } else body = init.body;
    }
    setHeaders(headers, opts.headers);
    setHeaders(headers, init.headers);
    setHeaders(headers, (_init$params = init.params) === null || _init$params === void 0 ? void 0 : _init$params.header);
    const explode = (_ref = (_init$querySerializer = (_init$querySerializer2 = init.querySerializer) === null || _init$querySerializer2 === void 0 || (_init$querySerializer2 = _init$querySerializer2.array) === null || _init$querySerializer2 === void 0 ? void 0 : _init$querySerializer2.explode) !== null && _init$querySerializer !== void 0 ? _init$querySerializer : (_opts$querySerializer = opts.querySerializer) === null || _opts$querySerializer === void 0 || (_opts$querySerializer = _opts$querySerializer.array) === null || _opts$querySerializer === void 0 ? void 0 : _opts$querySerializer.explode) !== null && _ref !== void 0 ? _ref : true;
    const response = await send(new Request(buildUrl(opts.baseUrl, path2, init.params, explode), _objectSpread2({
      method: method2,
      headers,
      body,
      signal: init.signal
    }, init.duplex && { duplex: init.duplex })), (_init$fetch = init.fetch) !== null && _init$fetch !== void 0 ? _init$fetch : baseFetch, {
      schemaPath: path2,
      params: (_init$params2 = init.params) !== null && _init$params2 !== void 0 ? _init$params2 : {}
    });
    if (hasEmptyBody(response)) return response.ok ? {
      data: void 0,
      response
    } : {
      error: void 0,
      response
    };
    if (response.ok) {
      var _init$parseAs;
      return {
        data: await readData(response, (_init$parseAs = init.parseAs) !== null && _init$parseAs !== void 0 ? _init$parseAs : "json"),
        response
      };
    }
    return {
      error: await readError(response),
      response
    };
  }
  const method = (name) => (path2, init) => request(name, path2, init);
  return {
    GET: method("GET"),
    PUT: method("PUT"),
    POST: method("POST"),
    DELETE: method("DELETE"),
    PATCH: method("PATCH"),
    use(...middleware) {
      middlewares = [...middlewares, ...middleware];
    },
    eject(...middleware) {
      middlewares = middlewares.filter((m) => !middleware.includes(m));
    }
  };
}
function _asyncIterator(r) {
  var n, t, o, e = 2;
  for ("undefined" != typeof Symbol && (t = Symbol.asyncIterator, o = Symbol.iterator); e--; ) {
    if (t && null != (n = r[t])) return n.call(r);
    if (o && null != (n = r[o])) return new AsyncFromSyncIterator(n.call(r));
    t = "@@asyncIterator", o = "@@iterator";
  }
  throw new TypeError("Object is not async iterable");
}
function AsyncFromSyncIterator(r) {
  function AsyncFromSyncIteratorContinuation(r2) {
    if (Object(r2) !== r2) return Promise.reject(/* @__PURE__ */ new TypeError(r2 + " is not an object."));
    var n = r2.done;
    return Promise.resolve(r2.value).then(function(r3) {
      return {
        value: r3,
        done: n
      };
    });
  }
  return AsyncFromSyncIterator = function AsyncFromSyncIterator2(r2) {
    this.s = r2, this.n = r2.next;
  }, AsyncFromSyncIterator.prototype = {
    s: null,
    n: null,
    next: function next() {
      return AsyncFromSyncIteratorContinuation(this.n.apply(this.s, arguments));
    },
    "return": function _return(r2) {
      var n = this.s["return"];
      return void 0 === n ? Promise.resolve({
        value: r2,
        done: true
      }) : AsyncFromSyncIteratorContinuation(n.apply(this.s, arguments));
    },
    "throw": function _throw(r2) {
      var n = this.s["return"];
      return void 0 === n ? Promise.reject(r2) : AsyncFromSyncIteratorContinuation(n.apply(this.s, arguments));
    }
  }, new AsyncFromSyncIterator(r);
}
function _OverloadYield(e, d) {
  this.v = e, this.k = d;
}
function _awaitAsyncGenerator(e) {
  return new _OverloadYield(e, 0);
}
function _wrapAsyncGenerator(e) {
  return function() {
    return new AsyncGenerator(e.apply(this, arguments));
  };
}
function AsyncGenerator(e) {
  var r, t;
  function resume(r2, t2) {
    try {
      var n = e[r2](t2), o = n.value, u = o instanceof _OverloadYield;
      Promise.resolve(u ? o.v : o).then(function(t3) {
        if (u) {
          var i = "return" === r2 ? "return" : "next";
          if (!o.k || t3.done) return resume(i, t3);
          t3 = e[i](t3).value;
        }
        settle(n.done ? "return" : "normal", t3);
      }, function(e2) {
        resume("throw", e2);
      });
    } catch (e2) {
      settle("throw", e2);
    }
  }
  function settle(e2, n) {
    switch (e2) {
      case "return":
        r.resolve({
          value: n,
          done: true
        });
        break;
      case "throw":
        r.reject(n);
        break;
      default:
        r.resolve({
          value: n,
          done: false
        });
    }
    (r = r.next) ? resume(r.key, r.arg) : t = null;
  }
  this._invoke = function(e2, n) {
    return new Promise(function(o, u) {
      var i = {
        key: e2,
        arg: n,
        resolve: o,
        reject: u,
        next: null
      };
      t ? t = t.next = i : (r = t = i, resume(e2, n));
    });
  }, "function" != typeof e["return"] && (this["return"] = void 0);
}
AsyncGenerator.prototype["function" == typeof Symbol && Symbol.asyncIterator || "@@asyncIterator"] = function() {
  return this;
}, AsyncGenerator.prototype.next = function(e) {
  return this._invoke("next", e);
}, AsyncGenerator.prototype["throw"] = function(e) {
  return this._invoke("throw", e);
}, AsyncGenerator.prototype["return"] = function(e) {
  return this._invoke("return", e);
};
function formatLog(log) {
  return JSON.parse(JSON.stringify(log, (_, value) => typeof value === "bigint" ? value.toString() : value));
}
function createRpcLogger(logger) {
  function logEach(_x) {
    return _logEach.apply(this, arguments);
  }
  function _logEach() {
    _logEach = _wrapAsyncGenerator(function* (stream2) {
      var _iteratorAbruptCompletion = false;
      var _didIteratorError = false;
      var _iteratorError;
      try {
        for (var _iterator = _asyncIterator(stream2), _step; _iteratorAbruptCompletion = !(_step = yield _awaitAsyncGenerator(_iterator.next())).done; _iteratorAbruptCompletion = false) {
          const m = _step.value;
          var _logger$debug;
          (_logger$debug = logger.debug) === null || _logger$debug === void 0 || _logger$debug.call(logger, "Response stream:", formatLog(m));
          yield m;
        }
      } catch (err) {
        _didIteratorError = true;
        _iteratorError = err;
      } finally {
        try {
          if (_iteratorAbruptCompletion && _iterator.return != null) yield _awaitAsyncGenerator(_iterator.return());
        } finally {
          if (_didIteratorError) throw _iteratorError;
        }
      }
    });
    return _logEach.apply(this, arguments);
  }
  return (next) => async (req) => {
    var _logger$info;
    (_logger$info = logger.info) === null || _logger$info === void 0 || _logger$info.call(logger, `Request: POST ${req.url}`);
    const res = await next(req);
    if (res.stream) return _objectSpread2(_objectSpread2({}, res), {}, { message: logEach(res.message) });
    else {
      var _logger$info2;
      (_logger$info2 = logger.info) === null || _logger$info2 === void 0 || _logger$info2.call(logger, "Response:", formatLog(res.message));
    }
    return res;
  };
}
function createApiLogger(logger) {
  return {
    onRequest({ request }) {
      var _logger$info3;
      (_logger$info3 = logger.info) === null || _logger$info3 === void 0 || _logger$info3.call(logger, `Request ${request.method} ${request.url}`);
    },
    onResponse({ response }) {
      if (response.status >= 400) {
        var _logger$error;
        (_logger$error = logger.error) === null || _logger$error === void 0 || _logger$error.call(logger, "Response:", response.status, response.statusText);
      } else {
        var _logger$info4;
        (_logger$info4 = logger.info) === null || _logger$info4 === void 0 || _logger$info4.call(logger, "Response:", response.status, response.statusText);
      }
    }
  };
}
function apiErrorFromCode(code, content, errorClass = SandboxError, stackTrace) {
  if (code === 401) {
    const message = "Unauthorized, please check your credentials.";
    return new AuthenticationError(content ? `${message} - ${content}` : message);
  }
  if (code === 429) {
    const message = "Rate limit exceeded, please try again later";
    return new RateLimitError(content ? `${message} - ${content}` : message);
  }
  if (code === 503) {
    const message = "Service temporarily unavailable, please retry";
    return new ServiceBusyError(content ? `${message} - ${content}` : message);
  }
  const err = new errorClass(`${code}: ${content}`, stackTrace);
  if (err instanceof SandboxError) err.statusCode = code;
  return err;
}
function handleApiError(response, errorClass = SandboxError, stackTrace) {
  var _response$error, _response$error3;
  if (response.response.ok) return;
  const status = response.response.status;
  if (((_response$error = response.error) === null || _response$error === void 0 ? void 0 : _response$error.error_code) === GuestUnresponsiveError.code) return new GuestUnresponsiveError(`${response.error.message}. Resume the sandbox with \`onResume: 'reboot'\`.`);
  if (status === 401 || status === 429 || status === 503) {
    var _response$error$messa, _response$error2;
    return apiErrorFromCode(status, (_response$error$messa = (_response$error2 = response.error) === null || _response$error2 === void 0 ? void 0 : _response$error2.message) !== null && _response$error$messa !== void 0 ? _response$error$messa : response.error, errorClass, stackTrace);
  }
  return apiErrorFromCode(status, ((_response$error3 = response.error) === null || _response$error3 === void 0 ? void 0 : _response$error3.message) || response.error || response.response.statusText, errorClass, stackTrace);
}
var ApiClient = class {
  constructor(config, opts = {}) {
    var _config$headers, _opts$requireApiKey;
    _defineProperty2(this, "api", void 0);
    const hasAuthorization = Object.keys((_config$headers = config.headers) !== null && _config$headers !== void 0 ? _config$headers : {}).some((name) => name.toLowerCase() === "authorization");
    if (((_opts$requireApiKey = opts.requireApiKey) !== null && _opts$requireApiKey !== void 0 ? _opts$requireApiKey : true) && !config.apiKey && !hasAuthorization) throw new AuthenticationError("API key is required, please visit the API Keys tab at https://e2b.dev/dashboard?tab=keys to get your API key. You can either set the environment variable `E2B_API_KEY` or you can pass it directly to the sandbox like Sandbox.create({ apiKey: 'e2b_...' })");
    this.api = createHttpClient({
      baseUrl: config.apiUrl,
      fetch: withRetry(createApiFetch(config), config.retries, config.requestTimeoutMs),
      headers: _objectSpread2(_objectSpread2(_objectSpread2({}, defaultHeaders), config.apiKey && { "X-API-KEY": config.apiKey }), config.headers),
      querySerializer: { array: { explode: false } }
    });
    if (config.logger) this.api.use(createApiLogger(config.logger));
  }
};
async function getSignature({ path: path2, operation, user, expirationInSeconds, envdAccessToken }) {
  if (!envdAccessToken) throw new Error("Access token is not set and signature cannot be generated!");
  const signatureExpiration = expirationInSeconds != null ? Math.floor(Date.now() / 1e3) + expirationInSeconds : null;
  let signatureRaw;
  if (user == void 0) user = "";
  if (signatureExpiration === null) signatureRaw = `${path2}:${operation}:${user}:${envdAccessToken}`;
  else signatureRaw = `${path2}:${operation}:${user}:${envdAccessToken}:${signatureExpiration.toString()}`;
  return {
    signature: "v1_" + (await sha256(signatureRaw)).replace(/=+$/, ""),
    expiration: signatureExpiration
  };
}
var envdFetchers = /* @__PURE__ */ new Map();
var envdRpcFetchers = /* @__PURE__ */ new Map();
var envdUploadFetchers = /* @__PURE__ */ new Map();
var DEFAULT_ENVD_CONNECTION_LIMIT = 10;
var DEFAULT_ENVD_RPC_CONNECTION_LIMIT = 200;
var DEFAULT_ENVD_UPLOAD_CONNECTION_LIMIT = 50;
function createEnvdFetchForRuntime(currentRuntime = runtime, options = {}) {
  return createRuntimeFetch(currentRuntime, () => {
    var _options$connectionLi;
    return buildDispatchedFetch({
      connections: (_options$connectionLi = options.connectionLimit) !== null && _options$connectionLi !== void 0 ? _options$connectionLi : DEFAULT_ENVD_CONNECTION_LIMIT,
      proxy: options.proxy,
      httpVersion: options.httpVersion,
      loadUndici: options.loadUndici
    });
  }, { proxy: options.proxy });
}
function fetcherKey(proxy, httpVersion) {
  return `${httpVersion}:${proxy !== null && proxy !== void 0 ? proxy : ""}`;
}
function createEnvdFetch({ proxy, httpVersion = "2" } = {}) {
  const key = fetcherKey(proxy, httpVersion);
  const cached = envdFetchers.get(key);
  if (cached) return cached;
  const envdFetch = createEnvdFetchForRuntime(runtime, {
    proxy,
    httpVersion
  });
  envdFetchers.set(key, envdFetch);
  return envdFetch;
}
function createEnvdRpcFetch({ proxy, httpVersion = "2" } = {}) {
  const key = fetcherKey(proxy, httpVersion);
  const cached = envdRpcFetchers.get(key);
  if (cached) return cached;
  const envdRpcFetch = createEnvdFetchForRuntime(runtime, {
    connectionLimit: getEnvdRpcConnectionLimit(),
    proxy,
    httpVersion
  });
  envdRpcFetchers.set(key, envdRpcFetch);
  return envdRpcFetch;
}
function getEnvdRpcConnectionLimit() {
  return parsePositiveIntEnv("E2B_ENVD_RPC_CONNECTIONS", DEFAULT_ENVD_RPC_CONNECTION_LIMIT);
}
function createEnvdUploadFetch({ proxy } = {}) {
  const key = fetcherKey(proxy, "1.1");
  const cached = envdUploadFetchers.get(key);
  if (cached) return cached;
  const envdUploadFetch = createEnvdFetchForRuntime(runtime, {
    connectionLimit: getEnvdUploadConnectionLimit(),
    proxy,
    httpVersion: "1.1"
  });
  envdUploadFetchers.set(key, envdUploadFetch);
  return envdUploadFetch;
}
function getEnvdUploadConnectionLimit() {
  return parsePositiveIntEnv("E2B_ENVD_UPLOAD_CONNECTIONS", DEFAULT_ENVD_UPLOAD_CONNECTION_LIMIT);
}
var ENVD_DEBUG_FALLBACK = "99.99.99";
var ENVD_ENVD_CLOSE = "0.5.2";
var ENVD_OCTET_STREAM_UPLOAD = "0.5.7";
var file_process_process = /* @__PURE__ */ fileDesc("ChVwcm9jZXNzL3Byb2Nlc3MucHJvdG8SB3Byb2Nlc3MiSgoDUFRZEh8KBHNpemUYASABKAsyES5wcm9jZXNzLlBUWS5TaXplGiIKBFNpemUSDAoEY29scxgBIAEoDRIMCgRyb3dzGAIgASgNIqEBCg1Qcm9jZXNzQ29uZmlnEgsKA2NtZBgBIAEoCRIMCgRhcmdzGAIgAygJEi4KBGVudnMYAyADKAsyIC5wcm9jZXNzLlByb2Nlc3NDb25maWcuRW52c0VudHJ5EhAKA2N3ZBgEIAEoCUgAiAEBGisKCUVudnNFbnRyeRILCgNrZXkYASABKAkSDQoFdmFsdWUYAiABKAk6AjgBQgYKBF9jd2QiDQoLTGlzdFJlcXVlc3QiXAoLUHJvY2Vzc0luZm8SJgoGY29uZmlnGAEgASgLMhYucHJvY2Vzcy5Qcm9jZXNzQ29uZmlnEgsKA3BpZBgCIAEoDRIQCgN0YWcYAyABKAlIAIgBAUIGCgRfdGFnIjcKDExpc3RSZXNwb25zZRInCglwcm9jZXNzZXMYASADKAsyFC5wcm9jZXNzLlByb2Nlc3NJbmZvIpcBCgxTdGFydFJlcXVlc3QSJwoHcHJvY2VzcxgBIAEoCzIWLnByb2Nlc3MuUHJvY2Vzc0NvbmZpZxIeCgNwdHkYAiABKAsyDC5wcm9jZXNzLlBUWUgAiAEBEhAKA3RhZxgDIAEoCUgBiAEBEhIKBXN0ZGluGAQgASgISAKIAQFCBgoEX3B0eUIGCgRfdGFnQggKBl9zdGRpbiJiCg1VcGRhdGVSZXF1ZXN0EikKB3Byb2Nlc3MYASABKAsyGC5wcm9jZXNzLlByb2Nlc3NTZWxlY3RvchIeCgNwdHkYAiABKAsyDC5wcm9jZXNzLlBUWUgAiAEBQgYKBF9wdHkiEAoOVXBkYXRlUmVzcG9uc2UirwMKDFByb2Nlc3NFdmVudBIxCgVzdGFydBgBIAEoCzIgLnByb2Nlc3MuUHJvY2Vzc0V2ZW50LlN0YXJ0RXZlbnRIABIvCgRkYXRhGAIgASgLMh8ucHJvY2Vzcy5Qcm9jZXNzRXZlbnQuRGF0YUV2ZW50SAASLQoDZW5kGAMgASgLMh4ucHJvY2Vzcy5Qcm9jZXNzRXZlbnQuRW5kRXZlbnRIABI0CglrZWVwYWxpdmUYBCABKAsyHy5wcm9jZXNzLlByb2Nlc3NFdmVudC5LZWVwQWxpdmVIABoZCgpTdGFydEV2ZW50EgsKA3BpZBgBIAEoDRpICglEYXRhRXZlbnQSEAoGc3Rkb3V0GAEgASgMSAASEAoGc3RkZXJyGAIgASgMSAASDQoDcHR5GAMgASgMSABCCAoGb3V0cHV0GlsKCEVuZEV2ZW50EhEKCWV4aXRfY29kZRgBIAEoERIOCgZleGl0ZWQYAiABKAgSDgoGc3RhdHVzGAMgASgJEhIKBWVycm9yGAQgASgJSACIAQFCCAoGX2Vycm9yGgsKCUtlZXBBbGl2ZUIHCgVldmVudCI1Cg1TdGFydFJlc3BvbnNlEiQKBWV2ZW50GAEgASgLMhUucHJvY2Vzcy5Qcm9jZXNzRXZlbnQiNwoPQ29ubmVjdFJlc3BvbnNlEiQKBWV2ZW50GAEgASgLMhUucHJvY2Vzcy5Qcm9jZXNzRXZlbnQiYwoQU2VuZElucHV0UmVxdWVzdBIpCgdwcm9jZXNzGAEgASgLMhgucHJvY2Vzcy5Qcm9jZXNzU2VsZWN0b3ISJAoFaW5wdXQYAiABKAsyFS5wcm9jZXNzLlByb2Nlc3NJbnB1dCITChFTZW5kSW5wdXRSZXNwb25zZSI3CgxQcm9jZXNzSW5wdXQSDwoFc3RkaW4YASABKAxIABINCgNwdHkYAiABKAxIAEIHCgVpbnB1dCLCAgoSU3RyZWFtSW5wdXRSZXF1ZXN0EjcKBXN0YXJ0GAEgASgLMiYucHJvY2Vzcy5TdHJlYW1JbnB1dFJlcXVlc3QuU3RhcnRFdmVudEgAEjUKBGRhdGEYAiABKAsyJS5wcm9jZXNzLlN0cmVhbUlucHV0UmVxdWVzdC5EYXRhRXZlbnRIABI6CglrZWVwYWxpdmUYAyABKAsyJS5wcm9jZXNzLlN0cmVhbUlucHV0UmVxdWVzdC5LZWVwQWxpdmVIABo3CgpTdGFydEV2ZW50EikKB3Byb2Nlc3MYASABKAsyGC5wcm9jZXNzLlByb2Nlc3NTZWxlY3RvchoxCglEYXRhRXZlbnQSJAoFaW5wdXQYAiABKAsyFS5wcm9jZXNzLlByb2Nlc3NJbnB1dBoLCglLZWVwQWxpdmVCBwoFZXZlbnQiFQoTU3RyZWFtSW5wdXRSZXNwb25zZSJfChFTZW5kU2lnbmFsUmVxdWVzdBIpCgdwcm9jZXNzGAEgASgLMhgucHJvY2Vzcy5Qcm9jZXNzU2VsZWN0b3ISHwoGc2lnbmFsGAIgASgOMg8ucHJvY2Vzcy5TaWduYWwiFAoSU2VuZFNpZ25hbFJlc3BvbnNlIj4KEUNsb3NlU3RkaW5SZXF1ZXN0EikKB3Byb2Nlc3MYASABKAsyGC5wcm9jZXNzLlByb2Nlc3NTZWxlY3RvciIUChJDbG9zZVN0ZGluUmVzcG9uc2UiOwoOQ29ubmVjdFJlcXVlc3QSKQoHcHJvY2VzcxgBIAEoCzIYLnByb2Nlc3MuUHJvY2Vzc1NlbGVjdG9yIjsKD1Byb2Nlc3NTZWxlY3RvchINCgNwaWQYASABKA1IABINCgN0YWcYAiABKAlIAEIKCghzZWxlY3RvcipICgZTaWduYWwSFgoSU0lHTkFMX1VOU1BFQ0lGSUVEEAASEgoOU0lHTkFMX1NJR1RFUk0QDxISCg5TSUdOQUxfU0lHS0lMTBAJMpEECgdQcm9jZXNzEjMKBExpc3QSFC5wcm9jZXNzLkxpc3RSZXF1ZXN0GhUucHJvY2Vzcy5MaXN0UmVzcG9uc2USPgoHQ29ubmVjdBIXLnByb2Nlc3MuQ29ubmVjdFJlcXVlc3QaGC5wcm9jZXNzLkNvbm5lY3RSZXNwb25zZTABEjgKBVN0YXJ0EhUucHJvY2Vzcy5TdGFydFJlcXVlc3QaFi5wcm9jZXNzLlN0YXJ0UmVzcG9uc2UwARI5CgZVcGRhdGUSFi5wcm9jZXNzLlVwZGF0ZVJlcXVlc3QaFy5wcm9jZXNzLlVwZGF0ZVJlc3BvbnNlEkoKC1N0cmVhbUlucHV0EhsucHJvY2Vzcy5TdHJlYW1JbnB1dFJlcXVlc3QaHC5wcm9jZXNzLlN0cmVhbUlucHV0UmVzcG9uc2UoARJCCglTZW5kSW5wdXQSGS5wcm9jZXNzLlNlbmRJbnB1dFJlcXVlc3QaGi5wcm9jZXNzLlNlbmRJbnB1dFJlc3BvbnNlEkUKClNlbmRTaWduYWwSGi5wcm9jZXNzLlNlbmRTaWduYWxSZXF1ZXN0GhsucHJvY2Vzcy5TZW5kU2lnbmFsUmVzcG9uc2USRQoKQ2xvc2VTdGRpbhIaLnByb2Nlc3MuQ2xvc2VTdGRpblJlcXVlc3QaGy5wcm9jZXNzLkNsb3NlU3RkaW5SZXNwb25zZUJXCgtjb20ucHJvY2Vzc0IMUHJvY2Vzc1Byb3RvUAGiAgNQWFiqAgdQcm9jZXNzygIHUHJvY2Vzc+ICE1Byb2Nlc3NcR1BCTWV0YWRhdGHqAgdQcm9jZXNzYgZwcm90bzM");
var StreamInputRequestSchema = /* @__PURE__ */ messageDesc(file_process_process, 14);
var Process = /* @__PURE__ */ serviceDesc(file_process_process, 0);
var CONNECTION_TERMINATED_MESSAGES = [
  "terminated",
  "The socket connection was closed unexpectedly",
  "error reading a body from connection",
  "Network connection lost",
  "network error"
];
function isConnectionTerminatedMessage(message) {
  if (!message) return false;
  return CONNECTION_TERMINATED_MESSAGES.some((fragment) => message.includes(fragment));
}
function isConnectionTerminatedError(err) {
  return err instanceof ConnectError && err.code === Code.Unknown && isConnectionTerminatedMessage(err.rawMessage);
}
function isTransportFailure(err) {
  if (isConnectionTerminatedError(err)) return true;
  return err instanceof ConnectError && err.code === Code.Unknown && isNetworkError(err.cause);
}
function isAmbiguousUnavailable(err) {
  return err instanceof ConnectError && err.code === Code.Unavailable && !isSandboxNotFoundMessage(err.rawMessage) && !isSandboxPortNotOpenMessage(err.rawMessage);
}
function formatSandboxUnreachableError(err, probeErr) {
  if (probeErr instanceof SandboxUnreachableError) {
    probeErr.cause = err;
    return probeErr;
  }
  const probeMessage = probeErr instanceof Error ? probeErr.message : String(probeErr);
  return new SandboxUnreachableError(`${err.message}: The sandbox could not be reached and its health probe failed too (${probeMessage}). It was not confirmed to be stopped \u2014 this is likely a network issue or envd inside the sandbox not being up yet; check the sandbox state with 'Sandbox.getInfo()'.`, { cause: err });
}
async function resolveTransportFailure(err, checkHealth) {
  let running;
  try {
    running = await checkHealth();
  } catch (probeErr) {
    return formatSandboxUnreachableError(err, probeErr);
  }
  if (running === false) return new SandboxNotRunningError(`${err.message}: The sandbox was killed or reached its end of life while the request was in flight.`, { cause: err });
}
var DEFAULT_ERROR_MAP$1 = {
  [Code.InvalidArgument]: (message) => new InvalidArgumentError(message),
  [Code.Unauthenticated]: (message) => new AuthenticationError(message),
  [Code.NotFound]: (message) => new NotFoundError(message),
  [Code.ResourceExhausted]: (message) => new RateLimitError(`${message}: Rate limit exceeded, please try again later.`),
  [Code.Unavailable]: formatSandboxUnavailableError,
  [Code.Canceled]: (message) => new TimeoutError(`${message}: This error is likely due to exceeding 'requestTimeoutMs'. You can pass the request timeout value as an option when making the request.`),
  [Code.DeadlineExceeded]: (message) => new TimeoutError(`${message}: This error is likely due to exceeding 'timeoutMs' \u2014 the total time a long running request (like command execution or directory watch) can be active. It can be modified by passing 'timeoutMs' when making the request. Use '0' to disable the timeout.`)
};
function handleRpcError(err, errorMap) {
  if (err instanceof ConnectError) {
    if (errorMap && err.code in errorMap) return errorMap[err.code](err.message);
    if (err.code in DEFAULT_ERROR_MAP$1) return DEFAULT_ERROR_MAP$1[err.code](err.message);
    return new SandboxError(`${err.code}: ${err.message}`);
  }
  return err;
}
async function handleRpcErrorWithHealthCheck(err, checkHealth, errorMap) {
  if (checkHealth && (isTransportFailure(err) || isAmbiguousUnavailable(err))) {
    const resolved = await resolveTransportFailure(err, checkHealth);
    if (resolved) return resolved;
  }
  return handleRpcError(err, errorMap);
}
async function killProcess(rpc, pid, signal, checkHealth) {
  try {
    await rpc.sendSignal({
      process: { selector: {
        case: "pid",
        value: pid
      } },
      signal: 9
    }, { signal });
    return true;
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return false;
    throw await handleRpcErrorWithHealthCheck(err, checkHealth);
  }
}
function encode64(value) {
  switch (runtime) {
    case "deno":
      return btoa(value);
    case "node":
      return Buffer.from(value).toString("base64");
    case "bun":
      return Buffer.from(value).toString("base64");
    default:
      return btoa(value);
  }
}
function authenticationHeader(envdVersion, username) {
  if (username == void 0 && compareVersions(envdVersion, "0.4.0") < 0) username = defaultUsername;
  if (!username) return {};
  return { Authorization: `Basic ${encode64(`${username}:`)}` };
}
async function rejectProxyUnavailableResponse(res) {
  if (res.status !== 502) return res;
  let message = "";
  try {
    message = await res.text();
  } catch (_unused) {
  }
  try {
    const body = JSON.parse(message);
    if (typeof (body === null || body === void 0 ? void 0 : body.code) === "string" && codeFromString(body.code) !== void 0) return new Response(message, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers
    });
    if (typeof (body === null || body === void 0 ? void 0 : body.message) === "string") message = body.message;
  } catch (_unused2) {
  }
  throw new ConnectError(message || `HTTP ${res.status}`, Code.Unavailable);
}
var DEFAULT_ERROR_MAP = {
  400: (message) => new InvalidArgumentError(message),
  401: (message) => new AuthenticationError(message),
  404: (message) => new NotFoundError(message),
  429: (message) => new RateLimitError(`${message}: The requests are being rate limited.`),
  502: formatSandboxUnavailableError,
  507: (message) => new NotEnoughSpaceError(message)
};
var HEALTH_CHECK_TIMEOUT_MS = 5e3;
async function checkSandboxHealth(envdApi) {
  const res = await envdApi.api.GET("/health", { signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS) });
  if (res.response.status === 502) {
    const err = formatSandboxUnavailableError(getEnvdApiErrorMessage(res));
    if (err instanceof SandboxNotRunningError) return false;
    throw err;
  }
  if (res.response.ok) return true;
}
function isFetchTransportFailure(err) {
  return err instanceof Error && (isConnectionTerminatedMessage(err.message) || isNetworkError(err));
}
async function handleEnvdApiFetchError(err, checkHealth) {
  if (checkHealth && isFetchTransportFailure(err)) {
    const resolved = await resolveTransportFailure(err, checkHealth);
    if (resolved) return resolved;
  }
  return err;
}
function getEnvdApiErrorMessage(res) {
  var _res$error;
  return (typeof res.error === "string" ? res.error : (_res$error = res.error) === null || _res$error === void 0 ? void 0 : _res$error.message) || res.response.statusText;
}
async function handleEnvdApiError(res, errorMap) {
  if (res.response.ok) return;
  const message = getEnvdApiErrorMessage(res);
  if (errorMap && res.response.status in errorMap) {
    var _errorMap$res$respons;
    return (_errorMap$res$respons = errorMap[res.response.status]) === null || _errorMap$res$respons === void 0 ? void 0 : _errorMap$res$respons.call(errorMap, message);
  }
  if (res.response.status in DEFAULT_ERROR_MAP) {
    var _DEFAULT_ERROR_MAP$re;
    return (_DEFAULT_ERROR_MAP$re = DEFAULT_ERROR_MAP[res.response.status]) === null || _DEFAULT_ERROR_MAP$re === void 0 ? void 0 : _DEFAULT_ERROR_MAP$re.call(DEFAULT_ERROR_MAP, message);
  }
  return new SandboxError(`${res.response.status}: ${message}`);
}
async function handleProcessStartEvent(events) {
  var _startEvent$event;
  const startEvent = (await events[Symbol.asyncIterator]().next()).value;
  if (((_startEvent$event = startEvent.event) === null || _startEvent$event === void 0 ? void 0 : _startEvent$event.event.case) !== "start") throw new Error("Expected start event");
  return startEvent.event.event.value.pid;
}
async function handleWatchDirStartEvent(events) {
  var _startEvent$event2;
  const startEvent = (await events[Symbol.asyncIterator]().next()).value;
  if (((_startEvent$event2 = startEvent.event) === null || _startEvent$event2 === void 0 ? void 0 : _startEvent$event2.case) !== "start") throw new Error("Expected start event");
  return startEvent.event.value;
}
var EnvdApiClient = class {
  constructor(config, metadata) {
    _defineProperty2(this, "api", void 0);
    _defineProperty2(this, "version", void 0);
    this.api = createHttpClient({
      baseUrl: config.apiUrl,
      fetch: config === null || config === void 0 ? void 0 : config.fetch,
      headers: _objectSpread2(_objectSpread2({}, config === null || config === void 0 ? void 0 : config.headers), config.envdAccessToken && { "X-Access-Token": config.envdAccessToken })
    });
    this.version = metadata.version;
    if (config.logger) this.api.use(createApiLogger(config.logger));
  }
};
var Filesystem$1 = /* @__PURE__ */ serviceDesc(/* @__PURE__ */ fileDesc("ChtmaWxlc3lzdGVtL2ZpbGVzeXN0ZW0ucHJvdG8SCmZpbGVzeXN0ZW0iMgoLTW92ZVJlcXVlc3QSDgoGc291cmNlGAEgASgJEhMKC2Rlc3RpbmF0aW9uGAIgASgJIjQKDE1vdmVSZXNwb25zZRIkCgVlbnRyeRgBIAEoCzIVLmZpbGVzeXN0ZW0uRW50cnlJbmZvIh4KDk1ha2VEaXJSZXF1ZXN0EgwKBHBhdGgYASABKAkiNwoPTWFrZURpclJlc3BvbnNlEiQKBWVudHJ5GAEgASgLMhUuZmlsZXN5c3RlbS5FbnRyeUluZm8iHQoNUmVtb3ZlUmVxdWVzdBIMCgRwYXRoGAEgASgJIhAKDlJlbW92ZVJlc3BvbnNlIhsKC1N0YXRSZXF1ZXN0EgwKBHBhdGgYASABKAkiNAoMU3RhdFJlc3BvbnNlEiQKBWVudHJ5GAEgASgLMhUuZmlsZXN5c3RlbS5FbnRyeUluZm8i+QIKCUVudHJ5SW5mbxIMCgRuYW1lGAEgASgJEiIKBHR5cGUYAiABKA4yFC5maWxlc3lzdGVtLkZpbGVUeXBlEgwKBHBhdGgYAyABKAkSDAoEc2l6ZRgEIAEoAxIMCgRtb2RlGAUgASgNEhMKC3Blcm1pc3Npb25zGAYgASgJEg0KBW93bmVyGAcgASgJEg0KBWdyb3VwGAggASgJEjEKDW1vZGlmaWVkX3RpbWUYCSABKAsyGi5nb29nbGUucHJvdG9idWYuVGltZXN0YW1wEhsKDnN5bWxpbmtfdGFyZ2V0GAogASgJSACIAQESNQoIbWV0YWRhdGEYCyADKAsyIy5maWxlc3lzdGVtLkVudHJ5SW5mby5NZXRhZGF0YUVudHJ5EhIKCmlzX3N5bWxpbmsYDCABKAgaLwoNTWV0YWRhdGFFbnRyeRILCgNrZXkYASABKAkSDQoFdmFsdWUYAiABKAk6AjgBQhEKD19zeW1saW5rX3RhcmdldCItCg5MaXN0RGlyUmVxdWVzdBIMCgRwYXRoGAEgASgJEg0KBWRlcHRoGAIgASgNIjkKD0xpc3REaXJSZXNwb25zZRImCgdlbnRyaWVzGAEgAygLMhUuZmlsZXN5c3RlbS5FbnRyeUluZm8iZwoPV2F0Y2hEaXJSZXF1ZXN0EgwKBHBhdGgYASABKAkSEQoJcmVjdXJzaXZlGAIgASgIEhUKDWluY2x1ZGVfZW50cnkYAyABKAgSHAoUYWxsb3dfbmV0d29ya19tb3VudHMYBCABKAgieQoPRmlsZXN5c3RlbUV2ZW50EgwKBG5hbWUYASABKAkSIwoEdHlwZRgCIAEoDjIVLmZpbGVzeXN0ZW0uRXZlbnRUeXBlEikKBWVudHJ5GAMgASgLMhUuZmlsZXN5c3RlbS5FbnRyeUluZm9IAIgBAUIICgZfZW50cnki4AEKEFdhdGNoRGlyUmVzcG9uc2USOAoFc3RhcnQYASABKAsyJy5maWxlc3lzdGVtLldhdGNoRGlyUmVzcG9uc2UuU3RhcnRFdmVudEgAEjEKCmZpbGVzeXN0ZW0YAiABKAsyGy5maWxlc3lzdGVtLkZpbGVzeXN0ZW1FdmVudEgAEjsKCWtlZXBhbGl2ZRgDIAEoCzImLmZpbGVzeXN0ZW0uV2F0Y2hEaXJSZXNwb25zZS5LZWVwQWxpdmVIABoMCgpTdGFydEV2ZW50GgsKCUtlZXBBbGl2ZUIHCgVldmVudCJsChRDcmVhdGVXYXRjaGVyUmVxdWVzdBIMCgRwYXRoGAEgASgJEhEKCXJlY3Vyc2l2ZRgCIAEoCBIVCg1pbmNsdWRlX2VudHJ5GAMgASgIEhwKFGFsbG93X25ldHdvcmtfbW91bnRzGAQgASgIIisKFUNyZWF0ZVdhdGNoZXJSZXNwb25zZRISCgp3YXRjaGVyX2lkGAEgASgJIi0KF0dldFdhdGNoZXJFdmVudHNSZXF1ZXN0EhIKCndhdGNoZXJfaWQYASABKAkiRwoYR2V0V2F0Y2hlckV2ZW50c1Jlc3BvbnNlEisKBmV2ZW50cxgBIAMoCzIbLmZpbGVzeXN0ZW0uRmlsZXN5c3RlbUV2ZW50IioKFFJlbW92ZVdhdGNoZXJSZXF1ZXN0EhIKCndhdGNoZXJfaWQYASABKAkiFwoVUmVtb3ZlV2F0Y2hlclJlc3BvbnNlKmkKCEZpbGVUeXBlEhkKFUZJTEVfVFlQRV9VTlNQRUNJRklFRBAAEhIKDkZJTEVfVFlQRV9GSUxFEAESFwoTRklMRV9UWVBFX0RJUkVDVE9SWRACEhUKEUZJTEVfVFlQRV9TWU1MSU5LEAMqmAEKCUV2ZW50VHlwZRIaChZFVkVOVF9UWVBFX1VOU1BFQ0lGSUVEEAASFQoRRVZFTlRfVFlQRV9DUkVBVEUQARIUChBFVkVOVF9UWVBFX1dSSVRFEAISFQoRRVZFTlRfVFlQRV9SRU1PVkUQAxIVChFFVkVOVF9UWVBFX1JFTkFNRRAEEhQKEEVWRU5UX1RZUEVfQ0hNT0QQBTKfBQoKRmlsZXN5c3RlbRI5CgRTdGF0EhcuZmlsZXN5c3RlbS5TdGF0UmVxdWVzdBoYLmZpbGVzeXN0ZW0uU3RhdFJlc3BvbnNlEkIKB01ha2VEaXISGi5maWxlc3lzdGVtLk1ha2VEaXJSZXF1ZXN0GhsuZmlsZXN5c3RlbS5NYWtlRGlyUmVzcG9uc2USOQoETW92ZRIXLmZpbGVzeXN0ZW0uTW92ZVJlcXVlc3QaGC5maWxlc3lzdGVtLk1vdmVSZXNwb25zZRJCCgdMaXN0RGlyEhouZmlsZXN5c3RlbS5MaXN0RGlyUmVxdWVzdBobLmZpbGVzeXN0ZW0uTGlzdERpclJlc3BvbnNlEj8KBlJlbW92ZRIZLmZpbGVzeXN0ZW0uUmVtb3ZlUmVxdWVzdBoaLmZpbGVzeXN0ZW0uUmVtb3ZlUmVzcG9uc2USRwoIV2F0Y2hEaXISGy5maWxlc3lzdGVtLldhdGNoRGlyUmVxdWVzdBocLmZpbGVzeXN0ZW0uV2F0Y2hEaXJSZXNwb25zZTABElQKDUNyZWF0ZVdhdGNoZXISIC5maWxlc3lzdGVtLkNyZWF0ZVdhdGNoZXJSZXF1ZXN0GiEuZmlsZXN5c3RlbS5DcmVhdGVXYXRjaGVyUmVzcG9uc2USXQoQR2V0V2F0Y2hlckV2ZW50cxIjLmZpbGVzeXN0ZW0uR2V0V2F0Y2hlckV2ZW50c1JlcXVlc3QaJC5maWxlc3lzdGVtLkdldFdhdGNoZXJFdmVudHNSZXNwb25zZRJUCg1SZW1vdmVXYXRjaGVyEiAuZmlsZXN5c3RlbS5SZW1vdmVXYXRjaGVyUmVxdWVzdBohLmZpbGVzeXN0ZW0uUmVtb3ZlV2F0Y2hlclJlc3BvbnNlQmkKDmNvbS5maWxlc3lzdGVtQg9GaWxlc3lzdGVtUHJvdG9QAaICA0ZYWKoCCkZpbGVzeXN0ZW3KAgpGaWxlc3lzdGVt4gIWRmlsZXN5c3RlbVxHUEJNZXRhZGF0YeoCCkZpbGVzeXN0ZW1iBnByb3RvMw", [file_google_protobuf_timestamp]), 0);
function mapEventType(type) {
  switch (type) {
    case 5:
      return "chmod";
    case 1:
      return "create";
    case 3:
      return "remove";
    case 4:
      return "rename";
    case 2:
      return "write";
  }
}
var WatchHandle = class {
  constructor(handleStop, events, onEvent, onExit, checkHealth) {
    this.handleStop = handleStop;
    this.events = events;
    this.onEvent = onEvent;
    this.onExit = onExit;
    this.checkHealth = checkHealth;
    _defineProperty2(this, "stopped", false);
    this.handleEvents();
  }
  /**
  * Stop watching the directory.
  *
  * `onExit` is then called asynchronously, with no error.
  */
  async stop() {
    var _this = this;
    _this.stopped = true;
    _this.handleStop();
  }
  iterateEvents() {
    var _this2 = this;
    return _wrapAsyncGenerator(function* () {
      try {
        var _iteratorAbruptCompletion = false;
        var _didIteratorError = false;
        var _iteratorError;
        try {
          for (var _iterator = _asyncIterator(_this2.events), _step; _iteratorAbruptCompletion = !(_step = yield _awaitAsyncGenerator(_iterator.next())).done; _iteratorAbruptCompletion = false) {
            const event = _step.value;
            switch (event.event.case) {
              case "filesystem":
                yield event.event;
            }
          }
        } catch (err) {
          _didIteratorError = true;
          _iteratorError = err;
        } finally {
          try {
            if (_iteratorAbruptCompletion && _iterator.return != null) yield _awaitAsyncGenerator(_iterator.return());
          } finally {
            if (_didIteratorError) throw _iteratorError;
          }
        }
      } catch (err) {
        if (_this2.stopped) return;
        throw yield _awaitAsyncGenerator(handleRpcErrorWithHealthCheck(err, _this2.checkHealth));
      }
    })();
  }
  async handleEvents() {
    var _this3 = this;
    let iterationError;
    try {
      var _iteratorAbruptCompletion2 = false;
      var _didIteratorError2 = false;
      var _iteratorError2;
      try {
        for (var _iterator2 = _asyncIterator(_this3.iterateEvents()), _step2; _iteratorAbruptCompletion2 = !(_step2 = await _iterator2.next()).done; _iteratorAbruptCompletion2 = false) {
          const event = _step2.value;
          {
            var _this$onEvent;
            const eventType = mapEventType(event.value.type);
            if (eventType === void 0) continue;
            await ((_this$onEvent = _this3.onEvent) === null || _this$onEvent === void 0 ? void 0 : _this$onEvent.call(_this3, {
              name: event.value.name,
              type: eventType,
              entry: event.value.entry ? mapEntryInfo(event.value.entry) : void 0
            }));
          }
        }
      } catch (err) {
        _didIteratorError2 = true;
        _iteratorError2 = err;
      } finally {
        try {
          if (_iteratorAbruptCompletion2 && _iterator2.return != null) await _iterator2.return();
        } finally {
          if (_didIteratorError2) throw _iteratorError2;
        }
      }
    } catch (err) {
      iterationError = err;
    }
    try {
      if (iterationError) {
        var _this$onExit;
        await ((_this$onExit = _this3.onExit) === null || _this$onExit === void 0 ? void 0 : _this$onExit.call(_this3, iterationError));
      } else {
        var _this$onExit2;
        await ((_this$onExit2 = _this3.onExit) === null || _this$onExit2 === void 0 ? void 0 : _this$onExit2.call(_this3));
      }
    } catch (_unused) {
    } finally {
      _this3.handleStop();
    }
  }
};
var FILESYSTEM_HTTP_ERROR_MAP = { 404: (message) => new FileNotFoundError(message) };
var FILESYSTEM_RPC_ERROR_MAP = { [Code.NotFound]: (message) => new FileNotFoundError(message) };
async function handleFilesystemRpcError(err, checkHealth) {
  return handleRpcErrorWithHealthCheck(err, checkHealth, FILESYSTEM_RPC_ERROR_MAP);
}
function handleFilesystemEnvdApiError(res) {
  return handleEnvdApiError(res, FILESYSTEM_HTTP_ERROR_MAP);
}
function mapFileType(fileType) {
  switch (fileType) {
    case 2:
      return "dir";
    case 1:
      return "file";
    case 3:
      return "symlink";
  }
}
function mapModifiedTime(modifiedTime) {
  if (!modifiedTime) return void 0;
  return new Date(Number(modifiedTime.seconds) * 1e3 + Math.floor(modifiedTime.nanos / 1e6));
}
function mapMetadata(metadata) {
  if (!metadata) return void 0;
  return Object.keys(metadata).length === 0 ? void 0 : metadata;
}
var METADATA_HEADER_PREFIX = "X-Metadata-";
var METADATA_KEY_REGEX = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;
var METADATA_VALUE_REGEX = /^[\x20-\x7e]*$/;
function validateMetadata2(metadata) {
  if (!metadata) return;
  for (const [key, value] of Object.entries(metadata)) {
    if (!METADATA_KEY_REGEX.test(key)) throw new InvalidArgumentError(`Invalid metadata key ${JSON.stringify(key)}: keys must be non-empty and use only HTTP token characters (letters, digits and !#$%&'*+-.^_\`|~).`);
    if (!METADATA_VALUE_REGEX.test(value)) throw new InvalidArgumentError(`Invalid metadata value for key ${JSON.stringify(key)}: values must be printable US-ASCII.`);
  }
}
function metadataHeaders(metadata) {
  if (!metadata) return {};
  const headers = {};
  for (const [key, value] of Object.entries(metadata)) headers[`${METADATA_HEADER_PREFIX}${key}`] = value;
  return headers;
}
function mapSymlinkTargetType(entry) {
  if (!entry.isSymlink) return void 0;
  switch (entry.type) {
    case 2:
      return "dir";
    case 1:
      return "file";
  }
}
function mapEntryInfo(entry) {
  return {
    name: entry.name,
    type: entry.isSymlink ? "symlink" : mapFileType(entry.type),
    path: entry.path,
    size: Number(entry.size),
    mode: entry.mode,
    permissions: entry.permissions,
    owner: entry.owner,
    group: entry.group,
    modifiedTime: mapModifiedTime(entry.modifiedTime),
    symlinkTarget: entry.symlinkTarget,
    symlinkTargetType: mapSymlinkTargetType(entry),
    metadata: mapMetadata(entry.metadata)
  };
}
var Filesystem = class {
  constructor(transport, envdApi, connectionConfig) {
    this.envdApi = envdApi;
    this.connectionConfig = connectionConfig;
    _defineProperty2(this, "rpc", void 0);
    _defineProperty2(this, "defaultWatchTimeout", 6e4);
    _defineProperty2(this, "defaultWatchRecursive", false);
    _defineProperty2(this, "checkHealth", void 0);
    _defineProperty2(this, "uploadFetch", void 0);
    const uploadFetch = createEnvdUploadFetch({ proxy: connectionConfig.proxy });
    this.uploadFetch = (request) => uploadFetch(request);
    this.rpc = createClient(Filesystem$1, transport);
    this.checkHealth = () => checkSandboxHealth(this.envdApi);
  }
  async read(path2, opts) {
    var _this = this;
    const format = (opts === null || opts === void 0 ? void 0 : opts.format) === void 0 ? "text" : opts.format;
    assertReadFormat(format);
    let user = opts === null || opts === void 0 ? void 0 : opts.user;
    if (user == void 0 && compareVersions(_this.envdApi.version, "0.4.0") < 0) user = defaultUsername;
    const headers = {};
    if (opts === null || opts === void 0 ? void 0 : opts.gzip) headers["Accept-Encoding"] = "gzip";
    if (format === "stream") {
      var _opts$requestTimeoutM;
      const requestTimeoutMs = (_opts$requestTimeoutM = opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs) !== null && _opts$requestTimeoutM !== void 0 ? _opts$requestTimeoutM : _this.connectionConfig.requestTimeoutMs;
      const { controller, clearStartTimeout, cleanup } = setupRequestController(requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal);
      try {
        var _opts$streamIdleTimeo;
        const res2 = await _this.envdApi.api.GET("/files", {
          params: { query: {
            path: path2,
            username: user
          } },
          parseAs: "stream",
          signal: controller.signal,
          headers
        }).catch(async (err3) => {
          throw await handleEnvdApiFetchError(err3, _this.checkHealth);
        });
        const err2 = await handleFilesystemEnvdApiError(res2);
        if (err2) {
          cleanup();
          throw err2;
        }
        return wrapStreamWithConnectionCleanup(res2.data, {
          clearStartTimeout,
          cleanup,
          controller,
          idleTimeoutMs: (_opts$streamIdleTimeo = opts === null || opts === void 0 ? void 0 : opts.streamIdleTimeoutMs) !== null && _opts$streamIdleTimeo !== void 0 ? _opts$streamIdleTimeo : requestTimeoutMs
        });
      } catch (err2) {
        cleanup();
        throw err2;
      }
    }
    const res = await _this.envdApi.api.GET("/files", {
      params: { query: {
        path: path2,
        username: user
      } },
      parseAs: format === "bytes" ? "arrayBuffer" : format,
      signal: _this.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal),
      headers
    }).catch(async (err2) => {
      throw await handleEnvdApiFetchError(err2, _this.checkHealth);
    });
    const err = await handleFilesystemEnvdApiError(res);
    if (err) throw err;
    if (res.response.headers.get("content-length") === "0") {
      if (format === "bytes") return /* @__PURE__ */ new Uint8Array(0);
      return format === "blob" ? new Blob([]) : "";
    }
    if (format === "bytes") return new Uint8Array(res.data);
    return res.data;
  }
  async write(pathOrFiles, dataOrOpts, opts) {
    var _this2 = this;
    var _writeOpts$useOctetSt;
    if (typeof pathOrFiles !== "string" && !Array.isArray(pathOrFiles)) throw new Error("Path or files are required");
    if (typeof pathOrFiles === "string" && Array.isArray(dataOrOpts)) throw new Error("Cannot specify both path and array of files. You have to specify either path and data for a single file or an array for multiple files.");
    const { path: path2, writeOpts, writeFiles } = typeof pathOrFiles === "string" ? {
      path: pathOrFiles,
      writeOpts: opts,
      writeFiles: [{ data: dataOrOpts }]
    } : {
      path: void 0,
      writeOpts: dataOrOpts,
      writeFiles: pathOrFiles
    };
    if (writeFiles.length === 0) return [];
    let user = writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.user;
    if (user == void 0 && compareVersions(_this2.envdApi.version, "0.4.0") < 0) user = defaultUsername;
    const useGzip = (writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.gzip) === true;
    if (useGzip && (writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.useOctetStream) === false) throw new InvalidArgumentError("`gzip` requires the octet-stream upload and can't be combined with `useOctetStream: false`.");
    const supportsOctetStream = compareVersions(_this2.envdApi.version, ENVD_OCTET_STREAM_UPLOAD) >= 0;
    const hasStreamableData = writeFiles.some((file) => isStreamableData(file.data));
    const useOctetStream = (((_writeOpts$useOctetSt = writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.useOctetStream) !== null && _writeOpts$useOctetSt !== void 0 ? _writeOpts$useOctetSt : hasStreamableData) || useGzip) && supportsOctetStream;
    if (hasStreamableData && !useOctetStream) {
      if (!supportsOctetStream) throw new TemplateError(`Uploading stream data requires envd ${ENVD_OCTET_STREAM_UPLOAD} or later.`);
      throw new InvalidArgumentError("Stream data (`ReadableStream` / `AsyncIterable`) is only uploaded with octet-stream; `useOctetStream: false` is not supported for it.");
    }
    const metadata = writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.metadata;
    validateMetadata2(metadata);
    if (metadata && Object.keys(metadata).length > 0 && compareVersions(_this2.envdApi.version, "0.6.2") < 0) throw new TemplateError("File metadata requires envd 0.6.2 or later.");
    const extraHeaders = metadataHeaders(metadata);
    const results = [];
    if (useOctetStream) {
      const headers = _objectSpread2({ "Content-Type": "application/octet-stream" }, extraHeaders);
      if (useGzip) headers["Content-Encoding"] = "gzip";
      const uploadResults = await Promise.all(writeFiles.map(async (file) => {
        const filePath = path2 !== null && path2 !== void 0 ? path2 : file.path;
        const { body, streamed, sourceError } = await toUploadBody(file.data, useGzip);
        const signal = streamed ? writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.signal : _this2.connectionConfig.getSignal(writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.requestTimeoutMs, writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.signal);
        const res = await _this2.envdApi.api.POST("/files", _objectSpread2({
          params: { query: {
            path: filePath,
            username: user
          } },
          body,
          headers,
          signal,
          fetch: _this2.uploadFetch
        }, streamed && { duplex: "half" })).catch(async (err2) => {
          const invalidChunk = sourceError();
          if (invalidChunk) throw invalidChunk;
          throw await handleEnvdApiFetchError(err2, _this2.checkHealth);
        });
        const err = await handleFilesystemEnvdApiError(res);
        if (err) throw err;
        const files = res.data;
        if (!files || files.length === 0) throw new Error("Expected to receive information about written file");
        for (const f of files) f.metadata = mapMetadata(f.metadata);
        return files;
      }));
      for (const files of uploadResults) results.push(...files);
    } else {
      const formData = new FormData();
      for (const file of writeFiles) {
        var _path;
        formData.append("file", await toBlob(file.data), (_path = file.path) !== null && _path !== void 0 ? _path : path2);
      }
      const res = await _this2.envdApi.api.POST("/files", {
        params: { query: {
          path: path2,
          username: user
        } },
        body: formData,
        headers: extraHeaders,
        signal: _this2.connectionConfig.getSignal(writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.requestTimeoutMs, writeOpts === null || writeOpts === void 0 ? void 0 : writeOpts.signal),
        fetch: _this2.uploadFetch
      }).catch(async (err2) => {
        throw await handleEnvdApiFetchError(err2, _this2.checkHealth);
      });
      const err = await handleFilesystemEnvdApiError(res);
      if (err) throw err;
      const files = res.data;
      if (!files || files.length === 0) throw new Error("Expected to receive information about written file");
      for (const f of files) f.metadata = mapMetadata(f.metadata);
      results.push(...files);
    }
    return results.length === 1 && path2 ? results[0] : results;
  }
  /**
  * Write multiple files.
  *
  *
  * Writing to a file that doesn't exist creates the file.
  *
  * Writing to a file that already exists overwrites the file.
  *
  * Writing to a file at path that doesn't exist creates the necessary directories.
  *
  * @param files list of files to write as `WriteEntry` objects, each containing `path` and `data`.
  * @param opts connection options.
  *
  * @returns information about the written files
  */
  async writeFiles(files, opts) {
    return this.write(files, opts);
  }
  /**
  * List entries in a directory.
  *
  * @param path path to the directory.
  * @param opts connection options.
  *
  * @returns list of entries in the sandbox filesystem directory.
  */
  async list(path2, opts) {
    var _this4 = this;
    if (typeof (opts === null || opts === void 0 ? void 0 : opts.depth) === "number" && opts.depth < 1) throw new InvalidArgumentError("depth should be at least one");
    try {
      var _opts$depth;
      const res = await _this4.rpc.listDir({
        path: path2,
        depth: (_opts$depth = opts === null || opts === void 0 ? void 0 : opts.depth) !== null && _opts$depth !== void 0 ? _opts$depth : 1
      }, {
        headers: authenticationHeader(_this4.envdApi.version, opts === null || opts === void 0 ? void 0 : opts.user),
        signal: _this4.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal)
      });
      const entries = [];
      for (const e of res.entries) {
        if (!mapFileType(e.type)) continue;
        entries.push(mapEntryInfo(e));
      }
      return entries;
    } catch (err) {
      throw await handleFilesystemRpcError(err, _this4.checkHealth);
    }
  }
  /**
  * Create a new directory and all directories along the way if needed on the specified path.
  *
  * @param path path to a new directory. For example '/dirA/dirB' when creating 'dirB'.
  * @param opts connection options.
  *
  * @returns `true` if the directory was created, `false` if it already exists.
  */
  async makeDir(path2, opts) {
    var _this5 = this;
    try {
      await _this5.rpc.makeDir({ path: path2 }, {
        headers: authenticationHeader(_this5.envdApi.version, opts === null || opts === void 0 ? void 0 : opts.user),
        signal: _this5.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal)
      });
      return true;
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.AlreadyExists) return false;
      throw await handleFilesystemRpcError(err, _this5.checkHealth);
    }
  }
  /**
  * Rename a file or directory.
  *
  * @param oldPath path to the file or directory to rename.
  * @param newPath new path for the file or directory.
  * @param opts connection options.
  *
  * @returns information about renamed file or directory.
  */
  async rename(oldPath, newPath, opts) {
    var _this6 = this;
    try {
      const entry = (await _this6.rpc.move({
        source: oldPath,
        destination: newPath
      }, {
        headers: authenticationHeader(_this6.envdApi.version, opts === null || opts === void 0 ? void 0 : opts.user),
        signal: _this6.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal)
      })).entry;
      if (!entry) throw new Error("Expected to receive information about moved object");
      return mapEntryInfo(entry);
    } catch (err) {
      throw await handleFilesystemRpcError(err, _this6.checkHealth);
    }
  }
  /**
  * Remove a file or directory.
  *
  * @param path path to a file or directory.
  * @param opts connection options.
  */
  async remove(path2, opts) {
    var _this7 = this;
    try {
      await _this7.rpc.remove({ path: path2 }, {
        headers: authenticationHeader(_this7.envdApi.version, opts === null || opts === void 0 ? void 0 : opts.user),
        signal: _this7.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal)
      });
    } catch (err) {
      throw await handleFilesystemRpcError(err, _this7.checkHealth);
    }
  }
  /**
  * Check if a file or a directory exists.
  *
  * @param path path to a file or a directory
  * @param opts connection options.
  *
  * @returns `true` if the file or directory exists, `false` otherwise
  */
  async exists(path2, opts) {
    var _this8 = this;
    try {
      await _this8.rpc.stat({ path: path2 }, {
        headers: authenticationHeader(_this8.envdApi.version, opts === null || opts === void 0 ? void 0 : opts.user),
        signal: _this8.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal)
      });
      return true;
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.NotFound) return false;
      throw await handleFilesystemRpcError(err, _this8.checkHealth);
    }
  }
  /**
  * Get information about a file or directory.
  *
  * @param path path to a file or directory.
  * @param opts connection options.
  *
  * @returns information about the file or directory like name, type, and path.
  */
  async getInfo(path2, opts) {
    var _this9 = this;
    try {
      const res = await _this9.rpc.stat({ path: path2 }, {
        headers: authenticationHeader(_this9.envdApi.version, opts === null || opts === void 0 ? void 0 : opts.user),
        signal: _this9.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal)
      });
      if (!res.entry) throw new Error("Expected to receive information about the file or directory");
      return mapEntryInfo(res.entry);
    } catch (err) {
      throw await handleFilesystemRpcError(err, _this9.checkHealth);
    }
  }
  /**
  * Start watching a directory for filesystem events.
  *
  * @param path path to directory to watch.
  * @param onEvent callback to call when an event in the directory occurs.
  * @param opts connection options.
  *
  * @returns `WatchHandle` object for stopping watching directory.
  */
  async watchDir(path2, onEvent, opts) {
    var _this10 = this;
    var _opts$requestTimeoutM2, _opts$recursive, _opts$includeEntry, _opts$allowNetworkMou, _opts$timeoutMs;
    if ((opts === null || opts === void 0 ? void 0 : opts.recursive) && _this10.envdApi.version && compareVersions(_this10.envdApi.version, "0.1.4") < 0) throw new TemplateError("You need to update the template to use recursive watching.");
    if ((opts === null || opts === void 0 ? void 0 : opts.includeEntry) && _this10.envdApi.version && compareVersions(_this10.envdApi.version, "0.6.3") < 0) throw new TemplateError("You need to update the template to include entry info in watch events.");
    if ((opts === null || opts === void 0 ? void 0 : opts.allowNetworkMounts) && _this10.envdApi.version && compareVersions(_this10.envdApi.version, "0.6.4") < 0) throw new TemplateError("You need to update the template to watch directories on network mounts.");
    const { controller, clearStartTimeout, cleanup } = setupRequestController((_opts$requestTimeoutM2 = opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs) !== null && _opts$requestTimeoutM2 !== void 0 ? _opts$requestTimeoutM2 : _this10.connectionConfig.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal);
    const events = _this10.rpc.watchDir({
      path: path2,
      recursive: (_opts$recursive = opts === null || opts === void 0 ? void 0 : opts.recursive) !== null && _opts$recursive !== void 0 ? _opts$recursive : _this10.defaultWatchRecursive,
      includeEntry: (_opts$includeEntry = opts === null || opts === void 0 ? void 0 : opts.includeEntry) !== null && _opts$includeEntry !== void 0 ? _opts$includeEntry : false,
      allowNetworkMounts: (_opts$allowNetworkMou = opts === null || opts === void 0 ? void 0 : opts.allowNetworkMounts) !== null && _opts$allowNetworkMou !== void 0 ? _opts$allowNetworkMou : false
    }, {
      headers: _objectSpread2(_objectSpread2({}, authenticationHeader(_this10.envdApi.version, opts === null || opts === void 0 ? void 0 : opts.user)), {}, { [KEEPALIVE_PING_HEADER]: 50 .toString() }),
      signal: controller.signal,
      timeoutMs: (_opts$timeoutMs = opts === null || opts === void 0 ? void 0 : opts.timeoutMs) !== null && _opts$timeoutMs !== void 0 ? _opts$timeoutMs : _this10.defaultWatchTimeout
    });
    try {
      await handleWatchDirStartEvent(events);
      clearStartTimeout();
      return new WatchHandle(cleanup, events, onEvent, opts === null || opts === void 0 ? void 0 : opts.onExit, _this10.checkHealth);
    } catch (err) {
      cleanup();
      throw await handleFilesystemRpcError(err, _this10.checkHealth);
    }
  }
};
function _asyncGeneratorDelegate(t) {
  var e = {}, n = false;
  function pump(e2, r) {
    return n = true, r = new Promise(function(n2) {
      n2(t[e2](r));
    }), {
      done: false,
      value: new _OverloadYield(r, 1)
    };
  }
  return e["undefined" != typeof Symbol && Symbol.iterator || "@@iterator"] = function() {
    return this;
  }, e.next = function(t2) {
    return n ? (n = false, t2) : pump("next", t2);
  }, "function" == typeof t["throw"] && (e["throw"] = function(t2) {
    if (n) throw n = false, t2;
    return pump("throw", t2);
  }), "function" == typeof t["return"] && (e["return"] = function(t2) {
    return n ? (n = false, t2) : pump("return", t2);
  }), e;
}
var CommandExitError = class extends SandboxError {
  constructor(result) {
    super(result.error);
    this.result = result;
    this.name = "CommandExitError";
  }
  /**
  * Command execution exit code.
  * `0` if the command finished successfully.
  */
  get exitCode() {
    return this.result.exitCode;
  }
  /**
  * Error message from command execution.
  */
  get error() {
    return this.result.error;
  }
  /**
  * Command execution stdout output.
  * `undefined` if the command was started with `retainOutput: false`.
  */
  get stdout() {
    return this.result.stdout;
  }
  /**
  * Command execution stderr output.
  * `undefined` if the command was started with `retainOutput: false`.
  */
  get stderr() {
    return this.result.stderr;
  }
};
var CommandHandle = class {
  /**
  * @hidden
  * @internal
  * @access protected
  */
  constructor(pid, handleDisconnect, handleKill, events, onStdout, onStderr, onPty, handleSendStdin, handleCloseStdin, checkHealth, retainOutput = true) {
    this.pid = pid;
    this.handleDisconnect = handleDisconnect;
    this.handleKill = handleKill;
    this.events = events;
    this.onStdout = onStdout;
    this.onStderr = onStderr;
    this.onPty = onPty;
    this.handleSendStdin = handleSendStdin;
    this.handleCloseStdin = handleCloseStdin;
    this.checkHealth = checkHealth;
    _defineProperty2(this, "_stdout", void 0);
    _defineProperty2(this, "_stderr", void 0);
    _defineProperty2(this, "stdoutDecoder", new TextDecoder());
    _defineProperty2(this, "stderrDecoder", new TextDecoder());
    _defineProperty2(this, "result", void 0);
    _defineProperty2(this, "iterationError", void 0);
    _defineProperty2(this, "disconnected", false);
    _defineProperty2(this, "_wait", void 0);
    if (retainOutput) {
      this._stdout = "";
      this._stderr = "";
    }
    this._wait = this.handleEvents();
  }
  /**
  * Command execution exit code.
  * `0` if the command finished successfully.
  *
  * It is `undefined` if the command is still running.
  */
  get exitCode() {
    var _this$result;
    return (_this$result = this.result) === null || _this$result === void 0 ? void 0 : _this$result.exitCode;
  }
  /**
  * Error message from command execution.
  */
  get error() {
    var _this$result2;
    return (_this$result2 = this.result) === null || _this$result2 === void 0 ? void 0 : _this$result2.error;
  }
  /**
  * Command execution stderr output.
  * `undefined` if the command was started with `retainOutput: false`.
  */
  get stderr() {
    return this._stderr;
  }
  /**
  * Command execution stdout output.
  * `undefined` if the command was started with `retainOutput: false`.
  */
  get stdout() {
    return this._stdout;
  }
  /**
  * Wait for the command to finish and return the result.
  * If the command exits with a non-zero exit code, it throws a `CommandExitError`.
  *
  * @returns `CommandResult` result of command execution.
  */
  async wait() {
    var _this = this;
    await _this._wait;
    if (_this.iterationError) throw _this.iterationError;
    if (!_this.result) throw new SandboxError("Process exited without a result");
    if (_this.result.exitCode !== 0) throw new CommandExitError(_this.result);
    return _this.result;
  }
  /**
  * Disconnect from the command.
  *
  * The command is not killed, but SDK stops receiving events from the command.
  * You can reconnect to the command using {@link Commands.connect}.
  *
  * Once it returns, the `onStdout`/`onStderr`/`onPty` callbacks are guaranteed
  * not to fire for output produced after this call. It does not wait for the
  * event handler to drain, so it returns promptly even for an idle command
  * whose stream produces no further output.
  */
  async disconnect() {
    var _this2 = this;
    _this2.disconnected = true;
    _this2.handleDisconnect();
  }
  /**
  * Kill the command.
  * It uses `SIGKILL` signal to kill the command.
  *
  * @returns `true` if the command was killed successfully, `false` if the command was not found.
  */
  async kill() {
    return await this.handleKill();
  }
  /**
  * Send data to the command stdin.
  *
  * The command must have been started with `stdin: true`.
  *
  * @param data data to send to the command.
  * @param opts connection options.
  */
  async sendStdin(data, opts) {
    var _this4 = this;
    if (!_this4.handleSendStdin) throw new SandboxError("Sending stdin is not supported for this command handle.");
    await _this4.handleSendStdin(data, opts);
  }
  /**
  * Close the command stdin.
  *
  * This signals EOF to the command. The command must have been started with
  * `stdin: true`.
  *
  * @param opts connection options.
  */
  async closeStdin(opts) {
    var _this5 = this;
    if (!_this5.handleCloseStdin) throw new SandboxError("Closing stdin is not supported for this command handle.");
    await _this5.handleCloseStdin(opts);
  }
  appendStdout(out) {
    if (this._stdout !== void 0) this._stdout += out;
  }
  appendStderr(out) {
    if (this._stderr !== void 0) this._stderr += out;
  }
  /**
  * Flush any bytes still buffered in the stream decoders.
  *
  * Incomplete trailing UTF-8 sequences are emitted as replacement
  * characters, matching the per-chunk decoding behavior.
  */
  *flushDecoders() {
    const stdoutRest = this.stdoutDecoder.decode();
    if (stdoutRest) {
      this.appendStdout(stdoutRest);
      yield [
        stdoutRest,
        null,
        null
      ];
    }
    const stderrRest = this.stderrDecoder.decode();
    if (stderrRest) {
      this.appendStderr(stderrRest);
      yield [
        null,
        stderrRest,
        null
      ];
    }
  }
  iterateEvents() {
    var _this6 = this;
    return _wrapAsyncGenerator(function* () {
      try {
        var _iteratorAbruptCompletion = false;
        var _didIteratorError = false;
        var _iteratorError;
        try {
          for (var _iterator = _asyncIterator(_this6.events), _step; _iteratorAbruptCompletion = !(_step = yield _awaitAsyncGenerator(_iterator.next())).done; _iteratorAbruptCompletion = false) {
            const event = _step.value;
            {
              var _event$event;
              const e = event === null || event === void 0 || (_event$event = event.event) === null || _event$event === void 0 ? void 0 : _event$event.event;
              let out;
              switch (e === null || e === void 0 ? void 0 : e.case) {
                case "data":
                  switch (e.value.output.case) {
                    case "stdout":
                      out = _this6.stdoutDecoder.decode(e.value.output.value, { stream: true });
                      if (out) {
                        _this6.appendStdout(out);
                        yield [
                          out,
                          null,
                          null
                        ];
                      }
                      break;
                    case "stderr":
                      out = _this6.stderrDecoder.decode(e.value.output.value, { stream: true });
                      if (out) {
                        _this6.appendStderr(out);
                        yield [
                          null,
                          out,
                          null
                        ];
                      }
                      break;
                    case "pty":
                      yield [
                        null,
                        null,
                        e.value.output.value
                      ];
                  }
                  break;
                case "end": {
                  const flushed = [..._this6.flushDecoders()];
                  _this6.result = {
                    exitCode: e.value.exitCode,
                    error: e.value.error,
                    stdout: _this6.stdout,
                    stderr: _this6.stderr
                  };
                  for (const chunk of flushed) yield chunk;
                  break;
                }
              }
            }
          }
        } catch (err) {
          _didIteratorError = true;
          _iteratorError = err;
        } finally {
          try {
            if (_iteratorAbruptCompletion && _iterator.return != null) yield _awaitAsyncGenerator(_iterator.return());
          } finally {
            if (_didIteratorError) throw _iteratorError;
          }
        }
      } catch (e) {
        yield* _asyncGeneratorDelegate(_asyncIterator(_this6.flushDecoders()));
        throw e;
      }
      if (_this6.result === void 0) yield* _asyncGeneratorDelegate(_asyncIterator(_this6.flushDecoders()));
    })();
  }
  async handleEvents() {
    var _this7 = this;
    try {
      var _iteratorAbruptCompletion2 = false;
      var _didIteratorError2 = false;
      var _iteratorError2;
      try {
        for (var _iterator2 = _asyncIterator(_this7.iterateEvents()), _step2; _iteratorAbruptCompletion2 = !(_step2 = await _iterator2.next()).done; _iteratorAbruptCompletion2 = false) {
          const [stdout, stderr, pty] = _step2.value;
          if (_this7.disconnected) break;
          if (stdout !== null) {
            var _this$onStdout;
            await ((_this$onStdout = _this7.onStdout) === null || _this$onStdout === void 0 ? void 0 : _this$onStdout.call(_this7, stdout));
          } else if (stderr !== null) {
            var _this$onStderr;
            await ((_this$onStderr = _this7.onStderr) === null || _this$onStderr === void 0 ? void 0 : _this$onStderr.call(_this7, stderr));
          } else if (pty) {
            var _this$onPty;
            await ((_this$onPty = _this7.onPty) === null || _this$onPty === void 0 ? void 0 : _this$onPty.call(_this7, pty));
          }
        }
      } catch (err) {
        _didIteratorError2 = true;
        _iteratorError2 = err;
      } finally {
        try {
          if (_iteratorAbruptCompletion2 && _iterator2.return != null) await _iterator2.return();
        } finally {
          if (_didIteratorError2) throw _iteratorError2;
        }
      }
    } catch (e) {
      _this7.iterationError = await handleRpcErrorWithHealthCheck(e, _this7.checkHealth);
    } finally {
      _this7.handleDisconnect();
    }
  }
};
var CLOSE = Symbol("close");
var CommandInputHandle = class {
  /**
  * @hidden
  * @internal
  */
  constructor(rpc, pid, inputKind, opts, checkHealth, keepaliveIntervalMs = 5e4) {
    var _this = this;
    var _opts$timeoutMs;
    this.rpc = rpc;
    this.pid = pid;
    this.inputKind = inputKind;
    this.checkHealth = checkHealth;
    _defineProperty2(this, "queue", []);
    _defineProperty2(this, "completion", void 0);
    _defineProperty2(this, "keepaliveIntervalMs", void 0);
    _defineProperty2(this, "wake", void 0);
    _defineProperty2(this, "closing", false);
    _defineProperty2(this, "stopped", false);
    _defineProperty2(this, "failure", void 0);
    _defineProperty2(this, "closePromise", void 0);
    this.keepaliveIntervalMs = keepaliveIntervalMs;
    this.completion = this.rpc.streamInput(this.requests(), {
      signal: opts.signal,
      timeoutMs: (_opts$timeoutMs = opts.timeoutMs) !== null && _opts$timeoutMs !== void 0 ? _opts$timeoutMs : STREAM_INPUT_TIMEOUT_MS
    }).then(() => {
      this.stopped = true;
      this.notify();
    }).catch(async (error) => {
      _this.failure = await handleRpcErrorWithHealthCheck(error, _this.checkHealth);
      _this.stopped = true;
      _this.notify();
      throw _this.failure;
    });
    this.completion.catch(() => void 0);
  }
  /**
  * Enqueue input for transmission in call order.
  *
  * @param data Input data to send.
  * @returns A promise that resolves when the input is queued for ordered transmission.
  * @throws {NotFoundError} If the command or PTY does not exist.
  * @throws {TimeoutError} If the input stream times out.
  * @throws {SandboxError} If this handle is closed.
  */
  async send(data) {
    var _this2 = this;
    if (_this2.failure) throw _this2.failure;
    if (_this2.closing || _this2.stopped) throw new SandboxError("Cannot send input after the input handle is closed. Open a new one with `sandbox.commands.streamInput(pid)` or `sandbox.pty.streamInput(pid)`.");
    _this2.queue.push(data instanceof Uint8Array ? data.slice() : data);
    _this2.notify();
  }
  /**
  * Finish the input stream and wait for envd to acknowledge it.
  *
  * @returns A promise that resolves when envd acknowledges the end of the input stream.
  * @throws {NotFoundError} If the command or PTY does not exist.
  * @throws {TimeoutError} If the input stream times out.
  */
  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.queue.push(CLOSE);
    this.notify();
    this.closePromise = this.completion;
    return this.closePromise;
  }
  notify() {
    var _this$wake;
    (_this$wake = this.wake) === null || _this$wake === void 0 || _this$wake.call(this);
  }
  waitForInput() {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        this.wake = void 0;
        resolve(false);
      }, this.keepaliveIntervalMs);
      this.wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.wake = void 0;
        resolve(true);
      };
    });
  }
  requests() {
    var _this3 = this;
    return _wrapAsyncGenerator(function* () {
      yield create(StreamInputRequestSchema, { event: {
        case: "start",
        value: { process: { selector: {
          case: "pid",
          value: _this3.pid
        } } }
      } });
      while (!_this3.stopped) {
        if (_this3.queue.length > 0) {
          const input = _this3.queue.shift();
          if (input === CLOSE) return;
          const value = typeof input === "string" ? new TextEncoder().encode(input) : input;
          yield create(StreamInputRequestSchema, { event: {
            case: "data",
            value: { input: { input: {
              case: _this3.inputKind,
              value
            } } }
          } });
          continue;
        }
        if (!(yield _awaitAsyncGenerator(_this3.waitForInput())) && !_this3.stopped && _this3.queue.length === 0) yield create(StreamInputRequestSchema, { event: {
          case: "keepalive",
          value: {}
        } });
      }
    })();
  }
};
var Paginator = class {
  constructor(opts, limit, nextToken) {
    _defineProperty2(this, "opts", void 0);
    _defineProperty2(this, "limit", void 0);
    _defineProperty2(this, "_hasNext", void 0);
    _defineProperty2(this, "_nextToken", void 0);
    this.opts = opts;
    this.limit = limit;
    this._hasNext = true;
    this._nextToken = nextToken;
  }
  /**
  * Returns true if there are more items to fetch.
  */
  get hasNext() {
    return this._hasNext;
  }
  /**
  * Returns the next token to use for pagination.
  */
  get nextToken() {
    return this._nextToken;
  }
  /**
  * Update the pagination state from a response, reading the `x-next-token`
  * header. Concrete paginators call this from {@link Paginator.nextItems}
  * after fetching a page.
  */
  updatePagination(response) {
    this._nextToken = response.headers.get("x-next-token") || void 0;
    this._hasNext = !!this._nextToken;
  }
};
var ALL_TRAFFIC = "0.0.0.0/0";
function withCredentials(url2, username, password) {
  if (!username && !password) return url2;
  if (!username || !password) throw new InvalidArgumentError("Both username and password are required when using Git credentials.");
  let parsed;
  try {
    parsed = new URL(url2);
  } catch (_unused) {
    throw new InvalidArgumentError(`Invalid Git URL: ${url2}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new InvalidArgumentError("Only http(s) Git URLs support username/password credentials.");
  parsed.username = username;
  parsed.password = password;
  return parsed.toString();
}
function stripCredentials(url2) {
  let parsed;
  try {
    parsed = new URL(url2);
  } catch (_unused2) {
    return url2;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return url2;
  if (!parsed.username && !parsed.password) return url2;
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}
function deriveRepoDirFromUrl(url2) {
  let parsed;
  try {
    parsed = new URL(url2);
  } catch (_unused3) {
    return;
  }
  const lastSegment = parsed.pathname.replace(/\/+$/, "").split("/").pop();
  if (!lastSegment) return;
  return lastSegment.endsWith(".git") ? lastSegment.slice(0, -4) : lastSegment;
}
function buildGitCommand(args, repoPath) {
  const parts = ["git"];
  if (repoPath) parts.push("-C", repoPath);
  parts.push(...args);
  return parts.map((part) => shellQuote(part)).join(" ");
}
function buildPushArgs(remoteName, opts) {
  const { remote, branch, setUpstream } = opts;
  const args = ["push"];
  const targetRemote = remoteName !== null && remoteName !== void 0 ? remoteName : remote;
  if (setUpstream && targetRemote) args.push("--set-upstream");
  if (targetRemote) args.push(targetRemote);
  if (branch) args.push(branch);
  return args;
}
function parseAheadBehind(segment) {
  if (!segment) return {
    ahead: 0,
    behind: 0
  };
  let ahead = 0;
  let behind = 0;
  if (segment.includes("ahead")) try {
    ahead = Number.parseInt(segment.split("ahead")[1].split(",")[0].trim(), 10);
  } catch (_unused4) {
    ahead = 0;
  }
  if (segment.includes("behind")) try {
    behind = Number.parseInt(segment.split("behind")[1].split(",")[0].trim(), 10);
  } catch (_unused5) {
    behind = 0;
  }
  return {
    ahead,
    behind
  };
}
function normalizeBranchName(name) {
  if (name.startsWith("HEAD (detached at ")) return name.replace("HEAD (detached at ", "").replace(/\)$/, "");
  return name.replace("HEAD (no branch)", "HEAD").replace("No commits yet on ", "").replace("Initial commit on ", "");
}
function deriveStatus(indexStatus, workingStatus) {
  const statuses = /* @__PURE__ */ new Set([indexStatus, workingStatus]);
  if (statuses.has("U")) return "conflict";
  if (statuses.has("R")) return "renamed";
  if (statuses.has("C")) return "copied";
  if (statuses.has("D")) return "deleted";
  if (statuses.has("A")) return "added";
  if (statuses.has("M")) return "modified";
  if (statuses.has("T")) return "typechange";
  if (statuses.has("?")) return "untracked";
  return "unknown";
}
function parseGitStatus(output) {
  const lines = output.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line.trim().length > 0);
  let currentBranch;
  let upstream;
  let ahead = 0;
  let behind = 0;
  let detached = false;
  const fileStatus = [];
  if (lines.length === 0) return {
    currentBranch,
    upstream,
    ahead,
    behind,
    detached,
    fileStatus,
    isClean: true,
    hasChanges: false,
    hasStaged: false,
    hasUntracked: false,
    hasConflicts: false,
    totalCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictCount: 0
  };
  const branchLine = lines[0];
  if (branchLine.startsWith("## ")) {
    const branchInfo = branchLine.slice(3);
    const aheadStart = branchInfo.indexOf(" [");
    const branchPart = aheadStart === -1 ? branchInfo : branchInfo.slice(0, aheadStart);
    const aheadPart = aheadStart === -1 ? void 0 : branchInfo.slice(aheadStart + 2, -1);
    const normalizedBranch = normalizeBranchName(branchPart);
    const rawBranch = branchPart;
    if (rawBranch.startsWith("HEAD (detached at ") || rawBranch.includes("detached") || normalizedBranch.startsWith("HEAD")) detached = true;
    else if (normalizedBranch.includes("...")) {
      const [branch, upstreamBranch] = normalizedBranch.split("...");
      currentBranch = branch || void 0;
      upstream = upstreamBranch || void 0;
    } else currentBranch = normalizedBranch || void 0;
    const aheadBehind = parseAheadBehind(aheadPart);
    ahead = aheadBehind.ahead;
    behind = aheadBehind.behind;
  }
  for (const line of lines.slice(1)) {
    if (line.startsWith("?? ")) {
      const name2 = line.slice(3);
      fileStatus.push({
        name: name2,
        status: "untracked",
        indexStatus: "?",
        workingTreeStatus: "?",
        staged: false
      });
      continue;
    }
    if (line.length < 3) continue;
    const indexStatus = line[0];
    const workingTreeStatus = line[1];
    const path2 = line.slice(3);
    let renamedFrom;
    let name = path2;
    if (path2.includes(" -> ")) {
      const parts = path2.split(" -> ");
      renamedFrom = parts[0];
      name = parts.slice(1).join(" -> ");
    }
    fileStatus.push(_objectSpread2({
      name,
      status: deriveStatus(indexStatus, workingTreeStatus),
      indexStatus,
      workingTreeStatus,
      staged: indexStatus !== " " && indexStatus !== "?"
    }, renamedFrom ? { renamedFrom } : {}));
  }
  const totalCount = fileStatus.length;
  const stagedCount = fileStatus.filter((item) => item.staged).length;
  const untrackedCount = fileStatus.filter((item) => item.status === "untracked").length;
  const conflictCount = fileStatus.filter((item) => item.status === "conflict").length;
  const unstagedCount = totalCount - stagedCount;
  return {
    currentBranch,
    upstream,
    ahead,
    behind,
    detached,
    fileStatus,
    isClean: totalCount === 0,
    hasChanges: totalCount > 0,
    hasStaged: stagedCount > 0,
    hasUntracked: untrackedCount > 0,
    hasConflicts: conflictCount > 0,
    totalCount,
    stagedCount,
    unstagedCount,
    untrackedCount,
    conflictCount
  };
}
function parseGitBranches(output) {
  const branches = [];
  let currentBranch;
  const lines = output.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  for (const line of lines) {
    const parts = line.split("	");
    const name = parts[0];
    branches.push(name);
    if (parts.length > 1 && parts[1] === "*") currentBranch = name;
  }
  return {
    branches,
    currentBranch
  };
}
function isAuthFailure(err) {
  if (!(err instanceof CommandExitError)) return false;
  const message = `${err.stderr}
${err.stdout}`.toLowerCase();
  return [
    "authentication failed",
    "terminal prompts disabled",
    "could not read username",
    "invalid username or password",
    "access denied",
    "permission denied",
    "not authorized"
  ].some((snippet) => message.includes(snippet));
}
function getScopeFlag(scope) {
  if (scope !== "global" && scope !== "local" && scope !== "system") throw new InvalidArgumentError("Git config scope must be one of: global, local, system.");
  return `--${scope}`;
}
function isMissingUpstream(err) {
  if (!(err instanceof CommandExitError)) return false;
  const message = `${err.stderr}
${err.stdout}`.toLowerCase();
  return [
    "has no upstream branch",
    "no upstream branch",
    "no upstream configured",
    "no tracking information for the current branch",
    "no tracking information",
    "set the remote as upstream",
    "set the upstream branch",
    "please specify which branch you want to merge with"
  ].some((snippet) => message.includes(snippet));
}
function buildAuthErrorMessage(action, missingPassword) {
  if (missingPassword) return `Git ${action} requires a password/token for private repositories.`;
  return `Git ${action} requires credentials for private repositories.`;
}
function buildUpstreamErrorMessage(action) {
  if (action === "push") return "Git push failed because no upstream branch is configured. Set upstream once with { setUpstream: true } (and optional remote/branch), or pass remote and branch explicitly.";
  return "Git pull failed because no upstream branch is configured. Pass remote and branch explicitly, or set upstream once (push with { setUpstream: true } or run: git branch --set-upstream-to=origin/<branch> <branch>).";
}
function getRepoPathForScope(scope, path2) {
  if (scope !== "local") return;
  if (!path2) throw new InvalidArgumentError('A repository path is required when using scope "local".');
  return path2;
}
function _objectWithoutPropertiesLoose(r, e) {
  if (null == r) return {};
  var t = {};
  for (var n in r) if ({}.hasOwnProperty.call(r, n)) {
    if (e.includes(n)) continue;
    t[n] = r[n];
  }
  return t;
}
function _objectWithoutProperties(e, t) {
  if (null == e) return {};
  var o, r, i = _objectWithoutPropertiesLoose(e, t);
  if (Object.getOwnPropertySymbols) {
    var s = Object.getOwnPropertySymbols(e);
    for (r = 0; r < s.length; r++) o = s[r], t.includes(o) || {}.propertyIsEnumerable.call(e, o) && (i[o] = e[o]);
  }
  return i;
}
var _excluded$1 = [
  "username",
  "password",
  "branch",
  "depth",
  "path",
  "dangerouslyStoreCredentials"
];
var _excluded2 = ["bare", "initialBranch"];
var _excluded3 = ["fetch", "overwrite"];
var _excluded4 = ["force"];
var _excluded5 = ["files", "all"];
var _excluded6 = [
  "authorName",
  "authorEmail",
  "allowEmpty"
];
var _excluded7 = [
  "mode",
  "target",
  "paths"
];
var _excluded8 = [
  "paths",
  "staged",
  "worktree",
  "source"
];
var _excluded9 = [
  "remote",
  "branch",
  "setUpstream",
  "username",
  "password"
];
var _excluded10 = [
  "remote",
  "branch",
  "username",
  "password"
];
var _excluded11 = [
  "username",
  "password",
  "host",
  "protocol"
];
var _excluded12 = ["envs"];
var _excluded13 = ["envs"];
var DEFAULT_GIT_ENV = { GIT_TERMINAL_PROMPT: "0" };
var Git = class {
  constructor(commands) {
    this.commands = commands;
  }
  /**
  * Clone a git repository into the sandbox.
  *
  * @param url Git repository URL.
  * @param opts Clone options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async clone(url2, opts) {
    var _this = this;
    const _ref = opts !== null && opts !== void 0 ? opts : {}, { username, password, branch, depth, path: path2, dangerouslyStoreCredentials } = _ref, rest = _objectWithoutProperties(_ref, _excluded$1);
    if (password && !username) throw new InvalidArgumentError("Username is required when using a password or token for git clone.");
    const attemptClone = async (authUsername, authPassword) => {
      const urlWithCreds = authUsername && authPassword ? withCredentials(url2, authUsername, authPassword) : url2;
      const sanitizedUrl = stripCredentials(urlWithCreds);
      const stripInlineCreds = !dangerouslyStoreCredentials && sanitizedUrl !== urlWithCreds;
      const repoPath = stripInlineCreds ? path2 !== null && path2 !== void 0 ? path2 : deriveRepoDirFromUrl(url2) : path2;
      if (stripInlineCreds && !repoPath) throw new InvalidArgumentError("A destination path is required when using credentials without storing them.");
      const args = ["clone", urlWithCreds];
      if (branch) args.push("--branch", branch, "--single-branch");
      if (depth) args.push("--depth", depth.toString());
      if (repoPath) args.push(repoPath);
      const result = await _this.runGit(args, void 0, rest);
      if (stripInlineCreds) await _this.runGit([
        "remote",
        "set-url",
        "origin",
        sanitizedUrl
      ], repoPath, rest);
      return result;
    };
    try {
      return await attemptClone(username, password);
    } catch (err) {
      if (isAuthFailure(err)) throw new GitAuthError(buildAuthErrorMessage("clone", Boolean(username) && !password));
      throw err;
    }
  }
  /**
  * Initialize a new git repository.
  *
  * @param path Destination path for the repository.
  * @param opts Init options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async init(path2, opts) {
    var _this2 = this;
    const _ref2 = opts !== null && opts !== void 0 ? opts : {}, { bare, initialBranch } = _ref2, rest = _objectWithoutProperties(_ref2, _excluded2);
    const args = ["init"];
    if (initialBranch) args.push("--initial-branch", initialBranch);
    if (bare) args.push("--bare");
    args.push(path2);
    return _this2.runGit(args, void 0, rest);
  }
  /**
  * Add (or update) a remote for a repository.
  *
  * @param path Repository path.
  * @param name Remote name (for example, `"origin"`).
  * @param url Remote URL.
  * @param opts Remote add options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async remoteAdd(path2, name, url2, opts) {
    var _this3 = this;
    if (!name || !url2) throw new InvalidArgumentError("Both remote name and URL are required to add a git remote.");
    const _ref3 = opts !== null && opts !== void 0 ? opts : {}, { fetch: fetch2, overwrite } = _ref3, rest = _objectWithoutProperties(_ref3, _excluded3);
    const addArgs = ["remote", "add"];
    if (fetch2) addArgs.push("-f");
    addArgs.push(name, url2);
    if (!overwrite) return _this3.runGit(addArgs, path2, rest);
    let cmd = `${buildGitCommand(addArgs, path2)} || ${buildGitCommand([
      "remote",
      "set-url",
      name,
      url2
    ], path2)}`;
    if (fetch2) {
      const fetchCmd = buildGitCommand(["fetch", name], path2);
      cmd = `(${cmd}) && ${fetchCmd}`;
    }
    return _this3.runShell(cmd, rest);
  }
  /**
  * Get the URL for a git remote.
  *
  * Returns `undefined` when the remote does not exist.
  *
  * @param path Repository path.
  * @param name Remote name (for example, `"origin"`).
  * @param opts Command execution options.
  * @returns Remote URL if present.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async remoteGet(path2, name, opts) {
    var _this4 = this;
    if (!name) throw new InvalidArgumentError("Remote name is required.");
    const cmd = `${buildGitCommand([
      "remote",
      "get-url",
      name
    ], path2)} || true`;
    const trimmed = (await _this4.runShell(cmd, opts)).stdout.trim();
    return trimmed.length > 0 ? trimmed : void 0;
  }
  /**
  * Get repository status information.
  *
  * @param path Repository path.
  * @param opts Command execution options.
  * @returns Parsed git status.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async status(path2, opts) {
    return parseGitStatus((await this.runGit([
      "status",
      "--porcelain=1",
      "-b"
    ], path2, opts)).stdout);
  }
  /**
  * List branches in a repository.
  *
  * @param path Repository path.
  * @param opts Command execution options.
  * @returns Parsed branch list.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async branches(path2, opts) {
    return parseGitBranches((await this.runGit(["branch", "--format=%(refname:short)	%(HEAD)"], path2, opts)).stdout);
  }
  /**
  * Create and check out a new branch.
  *
  * @param path Repository path.
  * @param branch Branch name to create.
  * @param opts Command execution options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async createBranch(path2, branch, opts) {
    return this.runGit([
      "checkout",
      "-b",
      branch
    ], path2, opts);
  }
  /**
  * Check out an existing branch.
  *
  * @param path Repository path.
  * @param branch Branch name to check out.
  * @param opts Command execution options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async checkoutBranch(path2, branch, opts) {
    return this.runGit(["checkout", branch], path2, opts);
  }
  /**
  * Delete a branch.
  *
  * @param path Repository path.
  * @param branch Branch name to delete.
  * @param opts Delete options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async deleteBranch(path2, branch, opts) {
    var _this9 = this;
    const _ref4 = opts !== null && opts !== void 0 ? opts : {}, { force } = _ref4, rest = _objectWithoutProperties(_ref4, _excluded4);
    const args = [
      "branch",
      force ? "-D" : "-d",
      branch
    ];
    return _this9.runGit(args, path2, rest);
  }
  /**
  * Stage files for commit.
  *
  * @param path Repository path.
  * @param opts Add options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async add(path2, opts) {
    var _this10 = this;
    const _ref5 = opts !== null && opts !== void 0 ? opts : {}, { files, all = true } = _ref5, rest = _objectWithoutProperties(_ref5, _excluded5);
    const args = ["add"];
    if (!files || files.length === 0) args.push(all ? "-A" : ".");
    else args.push("--", ...files);
    return _this10.runGit(args, path2, rest);
  }
  /**
  * Create a commit in the repository.
  *
  * @param path Repository path.
  * @param message Commit message.
  * @param opts Commit options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async commit(path2, message, opts) {
    var _this11 = this;
    const _ref6 = opts !== null && opts !== void 0 ? opts : {}, { authorName, authorEmail, allowEmpty } = _ref6, rest = _objectWithoutProperties(_ref6, _excluded6);
    const args = [
      "commit",
      "-m",
      message
    ];
    if (allowEmpty) args.push("--allow-empty");
    const authorArgs = [];
    if (authorName) authorArgs.push("-c", `user.name=${authorName}`);
    if (authorEmail) authorArgs.push("-c", `user.email=${authorEmail}`);
    return _this11.runGit([...authorArgs, ...args], path2, rest);
  }
  /**
  * Reset the current HEAD to a specified state.
  *
  * @param path Repository path.
  * @param opts Reset options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async reset(path2, opts) {
    var _this12 = this;
    const _ref7 = opts !== null && opts !== void 0 ? opts : {}, { mode, target, paths } = _ref7, rest = _objectWithoutProperties(_ref7, _excluded7);
    const allowedModes = [
      "soft",
      "mixed",
      "hard",
      "merge",
      "keep"
    ];
    if (mode && !allowedModes.includes(mode)) throw new InvalidArgumentError(`Reset mode must be one of ${allowedModes.join(", ")}.`);
    const args = ["reset"];
    if (mode) args.push(`--${mode}`);
    if (target) args.push(target);
    if (paths && paths.length > 0) args.push("--", ...paths);
    return _this12.runGit(args, path2, rest);
  }
  /**
  * Restore working tree files or unstage changes.
  *
  * @param path Repository path.
  * @param opts Restore options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async restore(path2, opts) {
    var _this13 = this;
    const { paths, staged, worktree, source } = opts, rest = _objectWithoutProperties(opts, _excluded8);
    if (!paths || paths.length === 0) throw new InvalidArgumentError("At least one path is required.");
    let resolvedStaged = staged;
    let resolvedWorktree = worktree;
    if (staged === void 0 && worktree === void 0) resolvedWorktree = true;
    else if (staged === true && worktree === void 0) resolvedWorktree = false;
    else if (staged === void 0 && worktree !== void 0) resolvedStaged = false;
    if (resolvedStaged === false && resolvedWorktree === false) throw new InvalidArgumentError("At least one of staged or worktree must be true.");
    const args = ["restore"];
    if (resolvedWorktree) args.push("--worktree");
    if (resolvedStaged) args.push("--staged");
    if (source) args.push("--source", source);
    args.push("--", ...paths);
    return _this13.runGit(args, path2, rest);
  }
  /**
  * Push commits to a remote.
  *
  * @param path Repository path.
  * @param opts Push options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async push(path2, opts) {
    var _this14 = this;
    const _ref8 = opts !== null && opts !== void 0 ? opts : {}, { remote, branch, setUpstream = true, username, password } = _ref8, rest = _objectWithoutProperties(_ref8, _excluded9);
    if (password && !username) throw new InvalidArgumentError("Username is required when using a password or token for git push.");
    if (username && password) {
      const remoteName = await _this14.resolveRemoteName(path2, remote, rest);
      return _this14.withRemoteCredentials(path2, remoteName, username, password, rest, () => _this14.runGit(buildPushArgs(remoteName, {
        remote,
        branch,
        setUpstream
      }), path2, rest));
    }
    try {
      return await _this14.runGit(buildPushArgs(void 0, {
        remote,
        branch,
        setUpstream
      }), path2, rest);
    } catch (err) {
      if (isAuthFailure(err)) throw new GitAuthError(buildAuthErrorMessage("push", Boolean(username) && !password));
      if (isMissingUpstream(err)) throw new GitUpstreamError(buildUpstreamErrorMessage("push"));
      throw err;
    }
  }
  /**
  * Pull changes from a remote.
  *
  * @param path Repository path.
  * @param opts Pull options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async pull(path2, opts) {
    var _this15 = this;
    const _ref9 = opts !== null && opts !== void 0 ? opts : {}, { remote, branch, username, password } = _ref9, rest = _objectWithoutProperties(_ref9, _excluded10);
    if (password && !username) throw new InvalidArgumentError("Username is required when using a password or token for git pull.");
    if (!remote && !branch) {
      if (!await _this15.hasUpstream(path2, rest)) throw new GitUpstreamError(buildUpstreamErrorMessage("pull"));
    }
    const buildArgs = (remoteName) => {
      const args = ["pull"];
      const targetRemote = remoteName !== null && remoteName !== void 0 ? remoteName : remote;
      if (targetRemote) args.push(targetRemote);
      if (branch) args.push(branch);
      return args;
    };
    if (username && password) {
      const remoteName = await _this15.resolveRemoteName(path2, remote, rest);
      return _this15.withRemoteCredentials(path2, remoteName, username, password, rest, () => _this15.runGit(buildArgs(remoteName), path2, rest));
    }
    try {
      return await _this15.runGit(buildArgs(), path2, rest);
    } catch (err) {
      if (isAuthFailure(err)) throw new GitAuthError(buildAuthErrorMessage("pull", Boolean(username) && !password));
      if (isMissingUpstream(err)) throw new GitUpstreamError(buildUpstreamErrorMessage("pull"));
      throw err;
    }
  }
  /**
  * Set a git config value.
  *
  * Use `scope: "local"` together with `path` to configure a specific repository.
  *
  * @param key Git config key (for example, `"pull.rebase"`).
  * @param value Git config value.
  * @param opts Config options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async setConfig(key, value, opts) {
    var _this16 = this;
    var _opts$scope;
    if (!key) throw new InvalidArgumentError("Git config key is required.");
    const scope = (_opts$scope = opts === null || opts === void 0 ? void 0 : opts.scope) !== null && _opts$scope !== void 0 ? _opts$scope : "global";
    const scopeFlag = getScopeFlag(scope);
    const repoPath = getRepoPathForScope(scope, opts === null || opts === void 0 ? void 0 : opts.path);
    return _this16.runGit([
      "config",
      scopeFlag,
      key,
      value
    ], repoPath, opts);
  }
  /**
  * Get a git config value.
  *
  * Returns `undefined` when the key is not set in the requested scope.
  *
  * @param key Git config key (for example, `"pull.rebase"`).
  * @param opts Config options.
  * @returns The config value if present.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async getConfig(key, opts) {
    var _this17 = this;
    var _opts$scope2;
    if (!key) throw new InvalidArgumentError("Git config key is required.");
    const scope = (_opts$scope2 = opts === null || opts === void 0 ? void 0 : opts.scope) !== null && _opts$scope2 !== void 0 ? _opts$scope2 : "global";
    const scopeFlag = getScopeFlag(scope);
    const repoPath = getRepoPathForScope(scope, opts === null || opts === void 0 ? void 0 : opts.path);
    const cmd = `${buildGitCommand([
      "config",
      scopeFlag,
      "--get",
      key
    ], repoPath)} || true`;
    const trimmed = (await _this17.runShell(cmd, opts)).stdout.trim();
    return trimmed.length > 0 ? trimmed : void 0;
  }
  /**
  * Dangerously authenticate git globally via the credential helper.
  *
  * This persists credentials in the credential store.
  * Prefer short-lived credentials when possible.
  *
  * @param opts Authentication options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async dangerouslyAuthenticate(opts) {
    var _this18 = this;
    const { username, password, host, protocol } = opts, rest = _objectWithoutProperties(opts, _excluded11);
    if (!username || !password) throw new InvalidArgumentError("Both username and password are required to authenticate git.");
    const targetHost = (host !== null && host !== void 0 ? host : "github.com").trim();
    const credentialInput = [
      `protocol=${(protocol !== null && protocol !== void 0 ? protocol : "https").trim()}`,
      `host=${targetHost}`,
      `username=${username}`,
      `password=${password}`,
      "",
      ""
    ].join("\n");
    await _this18.runGit([
      "config",
      "--global",
      "credential.helper",
      "store"
    ], void 0, rest);
    const approveCmd = `printf %s ${shellQuote(credentialInput)} | ${buildGitCommand(["credential", "approve"])}`;
    return _this18.runShell(approveCmd, rest);
  }
  /**
  * Configure git user name and email.
  *
  * @param name Git user name.
  * @param email Git user email.
  * @param opts Config options.
  * @returns Command result from the command runner.
  *
  * @deprecated Run git with `sandbox.commands.run()` instead. The git module will be removed in the next major version.
  */
  async configureUser(name, email, opts) {
    var _this19 = this;
    var _opts$scope3;
    if (!name || !email) throw new InvalidArgumentError("Both name and email are required.");
    const scope = (_opts$scope3 = opts === null || opts === void 0 ? void 0 : opts.scope) !== null && _opts$scope3 !== void 0 ? _opts$scope3 : "global";
    const configOpts = _objectSpread2(_objectSpread2({}, opts), {}, { scope });
    await _this19.setConfig("user.name", name, configOpts);
    return _this19.setConfig("user.email", email, configOpts);
  }
  /**
  * Build and execute a git command inside the sandbox.
  *
  * @param args Git arguments to pass to the git binary.
  * @param repoPath Repository path used with `git -C`, if provided.
  * @param opts Command execution options.
  * @returns Command result from the command runner.
  */
  async runGit(args, repoPath, opts) {
    var _this20 = this;
    const _ref10 = opts !== null && opts !== void 0 ? opts : {}, { envs } = _ref10, rest = _objectWithoutProperties(_ref10, _excluded12);
    const cmd = buildGitCommand(args, repoPath);
    const mergedEnvs = _objectSpread2(_objectSpread2({}, DEFAULT_GIT_ENV), envs !== null && envs !== void 0 ? envs : {});
    return _this20.commands.run(cmd, _objectSpread2(_objectSpread2({}, rest), {}, { envs: mergedEnvs }));
  }
  /**
  * Execute a raw shell command while applying default git environment variables.
  * 
  Note: We can likely just modify runGit later to allow appending commands to the git but for now it's separate.
  */
  async runShell(cmd, opts) {
    var _this21 = this;
    const _ref11 = opts !== null && opts !== void 0 ? opts : {}, { envs } = _ref11, rest = _objectWithoutProperties(_ref11, _excluded13);
    const mergedEnvs = _objectSpread2(_objectSpread2({}, DEFAULT_GIT_ENV), envs !== null && envs !== void 0 ? envs : {});
    return _this21.commands.run(cmd, _objectSpread2(_objectSpread2({}, rest), {}, { envs: mergedEnvs }));
  }
  async getRemoteUrl(path2, remote, opts) {
    const url2 = (await this.runGit([
      "remote",
      "get-url",
      remote
    ], path2, opts)).stdout.trim();
    if (!url2) throw new InvalidArgumentError(`Remote "${remote}" URL not found in repository.`);
    return url2;
  }
  async resolveRemoteName(path2, remote, opts) {
    var _this23 = this;
    if (remote) return remote;
    const remotes = (await _this23.runGit(["remote"], path2, opts)).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    if (remotes.length === 1) return remotes[0];
    throw new InvalidArgumentError("Remote is required when using username/password and the repository has multiple remotes.");
  }
  async withRemoteCredentials(path2, remote, username, password, opts, operation) {
    var _this24 = this;
    const originalUrl = await _this24.getRemoteUrl(path2, remote, opts);
    const credentialUrl = withCredentials(originalUrl, username, password);
    await _this24.runGit([
      "remote",
      "set-url",
      remote,
      credentialUrl
    ], path2, opts);
    let result;
    let operationError;
    try {
      result = await operation();
    } catch (err) {
      operationError = err;
    }
    let restoreError;
    try {
      await _this24.runGit([
        "remote",
        "set-url",
        remote,
        originalUrl
      ], path2, opts);
    } catch (err) {
      restoreError = err;
    }
    if (operationError) throw operationError;
    if (restoreError) throw restoreError;
    return result;
  }
  async hasUpstream(path2, opts) {
    var _this25 = this;
    try {
      return (await _this25.runGit([
        "rev-parse",
        "--abbrev-ref",
        "--symbolic-full-name",
        "@{u}"
      ], path2, opts)).stdout.trim().length > 0;
    } catch (_unused) {
      return false;
    }
  }
};
function asyncIterableToReadableStream(iterable) {
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      var _iterator$return;
      await ((_iterator$return = iterator.return) === null || _iterator$return === void 0 ? void 0 : _iterator$return.call(iterator, reason));
    }
  });
}
function readableStreamToAsyncIterable(stream2) {
  return { [Symbol.asyncIterator]() {
    return _wrapAsyncGenerator(function* () {
      if (!stream2) return;
      const reader = stream2.getReader();
      try {
        while (true) {
          const { done, value } = yield _awaitAsyncGenerator(reader.read());
          if (done) return;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    })();
  } };
}
function createStreamingHttpClient(fetch2) {
  return async (request) => {
    const response = await fetch2(request.url, {
      method: request.method,
      headers: request.header,
      body: request.body ? asyncIterableToReadableStream(request.body) : void 0,
      signal: request.signal,
      duplex: "half"
    });
    return {
      status: response.status,
      header: response.headers,
      body: readableStreamToAsyncIterable(response.body),
      trailer: new Headers()
    };
  };
}
function createClientStreamingTransport({ baseUrl, fetch: fetch2, interceptors = [] }) {
  return createTransport({
    baseUrl,
    httpClient: createStreamingHttpClient(fetch2),
    useBinaryFormat: false,
    interceptors,
    acceptCompression: [],
    sendCompression: null,
    compressMinBytes: 1024,
    readMaxBytes: 4294967295,
    writeMaxBytes: 4294967295
  });
}
var Pty = class {
  constructor(transport, envdApi, connectionConfig, streamingTransport) {
    this.transport = transport;
    this.envdApi = envdApi;
    this.connectionConfig = connectionConfig;
    _defineProperty2(this, "rpc", void 0);
    _defineProperty2(this, "streamingRpc", void 0);
    _defineProperty2(this, "envdVersion", void 0);
    _defineProperty2(this, "checkHealth", void 0);
    _defineProperty2(this, "defaultPtyConnectionTimeout", 6e4);
    this.rpc = createClient(Process, this.transport);
    this.streamingRpc = createClient(Process, streamingTransport);
    this.envdVersion = envdApi.version;
    this.checkHealth = () => checkSandboxHealth(this.envdApi);
  }
  /**
  * Create a new PTY (pseudo-terminal).
  *
  * @param opts options for creating the PTY.
  *
  * @returns handle to interact with the PTY.
  */
  async create(opts) {
    var _this = this;
    var _opts$requestTimeoutM, _opts$envs, _envs$TERM, _envs$LANG, _envs$LC_ALL, _opts$timeoutMs;
    const requestTimeoutMs = (_opts$requestTimeoutM = opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs) !== null && _opts$requestTimeoutM !== void 0 ? _opts$requestTimeoutM : _this.connectionConfig.requestTimeoutMs;
    const envs = _objectSpread2({}, (_opts$envs = opts === null || opts === void 0 ? void 0 : opts.envs) !== null && _opts$envs !== void 0 ? _opts$envs : {});
    envs.TERM = (_envs$TERM = envs.TERM) !== null && _envs$TERM !== void 0 ? _envs$TERM : "xterm-256color";
    envs.LANG = (_envs$LANG = envs.LANG) !== null && _envs$LANG !== void 0 ? _envs$LANG : "C.UTF-8";
    envs.LC_ALL = (_envs$LC_ALL = envs.LC_ALL) !== null && _envs$LC_ALL !== void 0 ? _envs$LC_ALL : "C.UTF-8";
    const { controller, clearStartTimeout, cleanup } = setupRequestController(requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal);
    const events = _this.rpc.start({
      process: {
        cmd: "/bin/bash",
        args: ["-i", "-l"],
        envs,
        cwd: opts === null || opts === void 0 ? void 0 : opts.cwd
      },
      pty: { size: {
        cols: opts.cols,
        rows: opts.rows
      } }
    }, {
      headers: _objectSpread2(_objectSpread2({}, authenticationHeader(_this.envdVersion, opts === null || opts === void 0 ? void 0 : opts.user)), {}, { [KEEPALIVE_PING_HEADER]: 50 .toString() }),
      signal: controller.signal,
      timeoutMs: (_opts$timeoutMs = opts === null || opts === void 0 ? void 0 : opts.timeoutMs) !== null && _opts$timeoutMs !== void 0 ? _opts$timeoutMs : _this.defaultPtyConnectionTimeout
    });
    try {
      const pid = await handleProcessStartEvent(events);
      clearStartTimeout();
      return new CommandHandle(pid, cleanup, () => _this.kill(pid), events, void 0, void 0, opts.onData, void 0, void 0, _this.checkHealth);
    } catch (err) {
      cleanup();
      throw await handleRpcErrorWithHealthCheck(err, _this.checkHealth);
    }
  }
  /**
  * Connect to a running PTY.
  *
  * @param pid process ID of the PTY to connect to. You can get the list of running PTYs using {@link Commands.list}.
  * @param opts connection options.
  *
  * @returns handle to interact with the PTY.
  */
  async connect(pid, opts) {
    var _this2 = this;
    var _opts$requestTimeoutM2, _opts$timeoutMs2;
    const { controller, clearStartTimeout, cleanup } = setupRequestController((_opts$requestTimeoutM2 = opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs) !== null && _opts$requestTimeoutM2 !== void 0 ? _opts$requestTimeoutM2 : _this2.connectionConfig.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal);
    const events = _this2.rpc.connect({ process: { selector: {
      case: "pid",
      value: pid
    } } }, {
      signal: controller.signal,
      headers: { [KEEPALIVE_PING_HEADER]: 50 .toString() },
      timeoutMs: (_opts$timeoutMs2 = opts === null || opts === void 0 ? void 0 : opts.timeoutMs) !== null && _opts$timeoutMs2 !== void 0 ? _opts$timeoutMs2 : _this2.defaultPtyConnectionTimeout
    });
    try {
      const pid2 = await handleProcessStartEvent(events);
      clearStartTimeout();
      return new CommandHandle(pid2, cleanup, () => _this2.kill(pid2), events, void 0, void 0, opts === null || opts === void 0 ? void 0 : opts.onData, void 0, void 0, _this2.checkHealth);
    } catch (err) {
      cleanup();
      throw await handleRpcErrorWithHealthCheck(err, _this2.checkHealth);
    }
  }
  /**
  * Send input to a PTY.
  *
  * @param pid process ID of the PTY.
  * @param data input data to send to the PTY.
  * @param opts connection options.
  */
  async sendInput(pid, data, opts) {
    var _this3 = this;
    try {
      await _this3.rpc.sendInput({
        input: { input: {
          case: "pty",
          value: data
        } },
        process: { selector: {
          case: "pid",
          value: pid
        } }
      }, { signal: _this3.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal) });
    } catch (err) {
      throw await handleRpcErrorWithHealthCheck(err, _this3.checkHealth);
    }
  }
  /**
  * Open a persistent input stream to a PTY.
  *
  * Input sent through this stream is ordered relative to other `send` calls.
  * Use this instead of {@link Pty.sendInput} when ordering matters; each
  * `sendInput` call is a separate request. The stream sends keepalive messages
  * while idle.
  *
  * In browsers, this requires fetch request-body streaming support (Chromium
  * over HTTP/2).
  *
  * @param pid Process ID of the PTY.
  * @param opts Optional stream timeout and abort signal. `timeoutMs` defaults to `STREAM_INPUT_TIMEOUT_MS` (60_000 milliseconds).
  * @returns A handle whose `send()` method queues input in order and whose `close()` method ends the stream and waits for envd.
  * @throws {NotFoundError} If the PTY does not exist, surfaced from `send()` or `close()`.
  * @throws {TimeoutError} If the stream timeout expires, surfaced from `send()` or `close()`.
  * @example
  * ```ts
  * const input = sandbox.pty.streamInput(pid)
  * await input.send('echo hello\n')
  * await input.close()
  * ```
  */
  streamInput(pid, opts = {}) {
    return new CommandInputHandle(this.streamingRpc, pid, "pty", opts, this.checkHealth);
  }
  /**
  * Resize PTY.
  * Call this when the terminal window is resized and the number of columns and rows has changed.
  *
  * @param pid process ID of the PTY.
  * @param size new size of the PTY.
  * @param opts connection options.
  */
  async resize(pid, size, opts) {
    var _this4 = this;
    try {
      await _this4.rpc.update({
        process: { selector: {
          case: "pid",
          value: pid
        } },
        pty: { size }
      }, { signal: _this4.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal) });
    } catch (err) {
      throw await handleRpcErrorWithHealthCheck(err, _this4.checkHealth);
    }
  }
  /**
  * Kill a running PTY specified by process ID.
  * It uses `SIGKILL` signal to kill the PTY.
  *
  * @param pid process ID of the PTY.
  * @param opts connection options.
  *
  * @returns `true` if the PTY was killed, `false` if the PTY was not found.
  */
  async kill(pid, opts) {
    var _this5 = this;
    return killProcess(_this5.rpc, pid, _this5.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal), _this5.checkHealth);
  }
};
var DEFAULT_SHELL = [
  "/bin/bash",
  "-l",
  "-c"
];
var Commands = class {
  constructor(transport, envdApi, connectionConfig, streamingTransport) {
    this.envdApi = envdApi;
    this.connectionConfig = connectionConfig;
    _defineProperty2(this, "rpc", void 0);
    _defineProperty2(this, "streamingRpc", void 0);
    _defineProperty2(this, "defaultProcessConnectionTimeout", 6e4);
    _defineProperty2(this, "envdVersion", void 0);
    _defineProperty2(this, "checkHealth", void 0);
    this.rpc = createClient(Process, transport);
    this.streamingRpc = createClient(Process, streamingTransport);
    this.envdVersion = envdApi.version;
    this.checkHealth = () => checkSandboxHealth(this.envdApi);
  }
  /**
  * @hidden
  * @internal
  */
  get supportsStdinClose() {
    return compareVersions(this.envdVersion, ENVD_ENVD_CLOSE) >= 0;
  }
  /**
  * List all running commands and PTY sessions.
  *
  * @param opts connection options.
  *
  * @returns list of running commands and PTY sessions.
  */
  async list(opts) {
    var _this = this;
    try {
      return (await _this.rpc.list({}, { signal: _this.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal) })).processes.map((p) => _objectSpread2(_objectSpread2({ pid: p.pid }, p.tag && { tag: p.tag }), {}, {
        args: p.config.args,
        envs: p.config.envs,
        cmd: p.config.cmd
      }, p.config.cwd && { cwd: p.config.cwd }));
    } catch (err) {
      throw await handleRpcErrorWithHealthCheck(err, _this.checkHealth);
    }
  }
  /**
  * Send data to command stdin.
  *
  * @param pid process ID of the command. You can get the list of running commands using {@link Commands.list}.
  * @param data data to send to the command.
  * @param opts connection options.
  */
  async sendStdin(pid, data, opts) {
    var _this2 = this;
    try {
      const payload = typeof data === "string" ? new TextEncoder().encode(data) : data;
      await _this2.rpc.sendInput({
        process: { selector: {
          case: "pid",
          value: pid
        } },
        input: { input: {
          case: "stdin",
          value: payload
        } }
      }, { signal: _this2.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal) });
    } catch (err) {
      throw await handleRpcErrorWithHealthCheck(err, _this2.checkHealth);
    }
  }
  /**
  * Open a persistent input stream to a command.
  *
  * Input sent through this stream is ordered relative to other `send` calls.
  * Use this instead of {@link Commands.sendStdin} when ordering matters; each
  * `sendStdin` call is a separate request. The stream sends keepalive messages
  * while idle.
  *
  * In browsers, this requires fetch request-body streaming support (Chromium
  * over HTTP/2).
  *
  * @param pid Process ID of the command.
  * @param opts Optional stream timeout and abort signal. `timeoutMs` defaults to `STREAM_INPUT_TIMEOUT_MS` (60_000 milliseconds).
  * @returns A handle whose `send()` method queues input in order and whose `close()` method ends the stream and waits for envd.
  * @throws {NotFoundError} If the command does not exist, surfaced from `send()` or `close()`.
  * @throws {TimeoutError} If the stream timeout expires, surfaced from `send()` or `close()`.
  * @example
  * ```ts
  * const input = sandbox.commands.streamInput(pid)
  * await input.send('hello\n')
  * await input.close()
  * ```
  */
  streamInput(pid, opts = {}) {
    return new CommandInputHandle(this.streamingRpc, pid, "stdin", opts, this.checkHealth);
  }
  /**
  * Close command stdin.
  *
  * This signals EOF to the command. The command must have been started with `stdin: true`.
  *
  * @param pid process ID of the command. You can get the list of running commands using {@link Commands.list}.
  * @param opts connection options.
  */
  async closeStdin(pid, opts) {
    var _this3 = this;
    if (!_this3.supportsStdinClose) throw new SandboxError(`Sandbox envd version ${_this3.envdVersion} doesn't support closeStdin. Please rebuild your template to pick up the latest sandbox version.`);
    try {
      await _this3.rpc.closeStdin({ process: { selector: {
        case: "pid",
        value: pid
      } } }, { signal: _this3.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal) });
    } catch (err) {
      throw await handleRpcErrorWithHealthCheck(err, _this3.checkHealth);
    }
  }
  /**
  * Kill a running command specified by its process ID.
  * It uses `SIGKILL` signal to kill the command.
  *
  * @param pid process ID of the command. You can get the list of running commands using {@link Commands.list}.
  * @param opts connection options.
  *
  * @returns `true` if the command was killed, `false` if the command was not found.
  */
  async kill(pid, opts) {
    var _this4 = this;
    return killProcess(_this4.rpc, pid, _this4.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal), _this4.checkHealth);
  }
  /**
  * Connect to a running command.
  * You can use {@link CommandHandle.wait} to wait for the command to finish and get execution results.
  *
  * @param pid process ID of the command to connect to. You can get the list of running commands using {@link Commands.list}.
  * @param opts connection options.
  *
  * @returns `CommandHandle` handle to interact with the running command.
  */
  async connect(pid, opts) {
    var _this5 = this;
    var _opts$requestTimeoutM, _opts$timeoutMs;
    const { controller, clearStartTimeout, cleanup } = setupRequestController((_opts$requestTimeoutM = opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs) !== null && _opts$requestTimeoutM !== void 0 ? _opts$requestTimeoutM : _this5.connectionConfig.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal);
    const events = _this5.rpc.connect({ process: { selector: {
      case: "pid",
      value: pid
    } } }, {
      signal: controller.signal,
      headers: { [KEEPALIVE_PING_HEADER]: 50 .toString() },
      timeoutMs: (_opts$timeoutMs = opts === null || opts === void 0 ? void 0 : opts.timeoutMs) !== null && _opts$timeoutMs !== void 0 ? _opts$timeoutMs : _this5.defaultProcessConnectionTimeout
    });
    return _this5.createHandle(events, clearStartTimeout, cleanup, opts);
  }
  async run(cmd, opts) {
    const proc = await this.start(cmd, opts);
    return (opts === null || opts === void 0 ? void 0 : opts.background) ? proc : proc.wait();
  }
  async start(cmd, opts) {
    var _this7 = this;
    var _opts$shell, _opts$requestTimeoutM2, _opts$timeoutMs2;
    if ((opts === null || opts === void 0 ? void 0 : opts.stdin) === false && compareVersions(_this7.envdVersion, "0.3.0") < 0) throw new SandboxError(`Sandbox envd version ${_this7.envdVersion} can't specify stdin, it's always turned on. Please rebuild your template if you need this feature.`);
    const shellOpt = (_opts$shell = opts === null || opts === void 0 ? void 0 : opts.shell) !== null && _opts$shell !== void 0 ? _opts$shell : DEFAULT_SHELL;
    if (!Array.isArray(shellOpt) || !shellOpt[0]) throw new InvalidArgumentError("`shell` must start with the executable, e.g. `['/bin/sh', '-c']`. Omit `shell` to use the default `['/bin/bash', '-l', '-c']`.");
    const [shell, ...shellArgs] = shellOpt;
    const { controller, clearStartTimeout, cleanup } = setupRequestController((_opts$requestTimeoutM2 = opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs) !== null && _opts$requestTimeoutM2 !== void 0 ? _opts$requestTimeoutM2 : _this7.connectionConfig.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal);
    const events = _this7.rpc.start({
      process: {
        cmd: shell,
        cwd: opts === null || opts === void 0 ? void 0 : opts.cwd,
        envs: opts === null || opts === void 0 ? void 0 : opts.envs,
        args: [...shellArgs, cmd]
      },
      stdin: (opts === null || opts === void 0 ? void 0 : opts.stdin) || false
    }, {
      headers: _objectSpread2(_objectSpread2({}, authenticationHeader(_this7.envdVersion, opts === null || opts === void 0 ? void 0 : opts.user)), {}, { [KEEPALIVE_PING_HEADER]: 50 .toString() }),
      signal: controller.signal,
      timeoutMs: (_opts$timeoutMs2 = opts === null || opts === void 0 ? void 0 : opts.timeoutMs) !== null && _opts$timeoutMs2 !== void 0 ? _opts$timeoutMs2 : _this7.defaultProcessConnectionTimeout
    });
    return _this7.createHandle(events, clearStartTimeout, cleanup, opts);
  }
  async createHandle(events, clearStartTimeout, cleanup, opts) {
    var _this8 = this;
    try {
      var _opts$retainOutput;
      const pid = await handleProcessStartEvent(events);
      clearStartTimeout();
      return new CommandHandle(pid, cleanup, () => _this8.kill(pid), events, opts === null || opts === void 0 ? void 0 : opts.onStdout, opts === null || opts === void 0 ? void 0 : opts.onStderr, void 0, (data, stdinOpts) => _this8.sendStdin(pid, data, stdinOpts), (stdinOpts) => _this8.closeStdin(pid, stdinOpts), _this8.checkHealth, (_opts$retainOutput = opts === null || opts === void 0 ? void 0 : opts.retainOutput) !== null && _opts$retainOutput !== void 0 ? _opts$retainOutput : true);
    } catch (err) {
      cleanup();
      throw await handleRpcErrorWithHealthCheck(err, _this8.checkHealth);
    }
  }
};
var INVALID_IAM_TOKEN_NAME_CHARS = /[{}\u0000-\u001f\u007f-\u009f]/;
var RUNTIME_PROBED_PROPS = /* @__PURE__ */ new Set([
  "toJSON",
  "then",
  "toString",
  "valueOf"
]);
function runtimeProbeValue(prop, tokens, resolve) {
  const value = prop === "toString" ? () => Object.prototype.toString.call(tokens()) : prop === "valueOf" ? () => tokens() : {};
  Object.defineProperty(value, Symbol.toPrimitive, { value: resolve });
  return Object.defineProperty(value, "toJSON", {
    value: resolve,
    enumerable: true
  });
}
function validateIamTokenName(name) {
  if (name.length === 0 || INVALID_IAM_TOKEN_NAME_CHARS.test(name)) throw new InvalidArgumentError(`iam token name ${JSON.stringify(name)} is not usable: a token name cannot be empty or contain '{', '}' or control characters, because it is interpolated into the '\${e2b.identity.tokens.<name>}' placeholder the egress proxy resolves.`);
}
function iamTokenPlaceholder(name) {
  validateIamTokenName(name);
  return `\${e2b.identity.tokens.${name}}`;
}
function iamTokenPlaceholders(tokenNames, { validate }) {
  const tokens = {};
  for (const name of tokenNames) tokens[name] = iamTokenPlaceholder(name);
  const resolveUnregistered = (prop) => {
    if (!validate) return iamTokenPlaceholder(prop);
    throw new InvalidArgumentError(`Network transform references iam token '${prop}', which is not registered. ${tokenNames.length === 0 ? `Pass it to Sandbox.create as iam: { tokens: { '${prop}': Secret.iamToken({ audience, tokenType }) } }.` : `Registered tokens: ${tokenNames.map((name) => `'${name}'`).join(", ")}.`}`);
  };
  const proxy = new Proxy(tokens, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !Object.hasOwn(target, prop)) {
        if (RUNTIME_PROBED_PROPS.has(prop)) return runtimeProbeValue(prop, () => proxy, () => resolveUnregistered(prop));
        return resolveUnregistered(prop);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      return Object.hasOwn(target, prop);
    }
  });
  return proxy;
}
var FILE_UPLOAD_TIMEOUT_MS = 36e5;
var LogEntry = class {
  constructor(timestamp, level2, message) {
    _defineProperty2(this, "timestamp", void 0);
    _defineProperty2(this, "level", void 0);
    _defineProperty2(this, "message", void 0);
    this.timestamp = timestamp;
    this.level = level2;
    this.message = stripAnsi(message);
  }
  toString() {
    return `[${this.timestamp.toISOString()}] [${this.level}] ${this.message}`;
  }
};
var LogEntryStart = class extends LogEntry {
  constructor(timestamp, message) {
    super(timestamp, "debug", message);
  }
};
var LogEntryEnd = class extends LogEntry {
  constructor(timestamp, message) {
    super(timestamp, "debug", message);
  }
};
var levels = {
  error: source_default.red("ERROR"),
  warn: source_default.hex("#FF4400")("WARN "),
  info: source_default.hex("#FF8800")("INFO "),
  debug: source_default.gray("DEBUG")
};
var FIREFOX_SAFARI_STACK_REGEXP = /(^|@)\S+:\d+/;
var CHROME_IE_STACK_REGEXP = /^\s*at .*(\S+:\d+|\(native\))/m;
var SAFARI_NATIVE_CODE_REGEXP = /^(eval@)?(\[native code\])?$/;
function parse$1(error, options) {
  if (typeof error.stacktrace !== "undefined" || typeof error["opera#sourceloc"] !== "undefined") return parseOpera(error, options);
  else if (error.stack && CHROME_IE_STACK_REGEXP.test(error.stack)) return parseV8OrIE(error, options);
  else if (error.stack) return parseFFOrSafari(error, options);
  else if (options === null || options === void 0 ? void 0 : options.allowEmpty) return [];
  else throw new Error("Cannot parse given Error object");
}
function extractLocation(urlLike) {
  if (!urlLike.includes(":")) return [
    urlLike,
    void 0,
    void 0
  ];
  const parts = /(.+?)(?::(\d+))?(?::(\d+))?$/.exec(urlLike.replace(/[()]/g, ""));
  return [
    parts[1],
    parts[2] || void 0,
    parts[3] || void 0
  ];
}
function applySlice(lines, options) {
  if (options && options.slice != null) {
    if (Array.isArray(options.slice)) return lines.slice(options.slice[0], options.slice[1]);
    return lines.slice(0, options.slice);
  }
  return lines;
}
function parseV8OrIE(error, options) {
  return parseV8OrIeString(error.stack, options);
}
function parseV8OrIeString(stack, options) {
  return applySlice(stack.split("\n").filter((line) => {
    return !!line.match(CHROME_IE_STACK_REGEXP);
  }), options).map((line) => {
    if (line.includes("(eval ")) line = line.replace(/eval code/g, "eval").replace(/(\(eval at [^()]*)|(,.*$)/g, "");
    let sanitizedLine = line.replace(/^\s+/, "").replace(/\(eval code/g, "(").replace(/^.*?\s+/, "");
    const location = sanitizedLine.match(/ (\(.+\)$)/);
    sanitizedLine = location ? sanitizedLine.replace(location[0], "") : sanitizedLine;
    const locationParts = extractLocation(location ? location[1] : sanitizedLine);
    return {
      function: location && sanitizedLine || void 0,
      file: ["eval", "<anonymous>"].includes(locationParts[0]) ? void 0 : locationParts[0],
      line: locationParts[1] ? +locationParts[1] : void 0,
      col: locationParts[2] ? +locationParts[2] : void 0,
      raw: line
    };
  });
}
function parseFFOrSafari(error, options) {
  return parseFFOrSafariString(error.stack, options);
}
function parseFFOrSafariString(stack, options) {
  return applySlice(stack.split("\n").filter((line) => {
    return !line.match(SAFARI_NATIVE_CODE_REGEXP);
  }), options).map((line) => {
    if (line.includes(" > eval")) line = line.replace(/ line (\d+)(?: > eval line \d+)* > eval:\d+:\d+/g, ":$1");
    if (!line.includes("@") && !line.includes(":")) return { function: line };
    else {
      const functionNameRegex = /(([^\n\r"\u2028\u2029]*".[^\n\r"\u2028\u2029]*"[^\n\r@\u2028\u2029]*(?:@[^\n\r"\u2028\u2029]*"[^\n\r@\u2028\u2029]*)*(?:[\n\r\u2028\u2029][^@]*)?)?[^@]*)@/;
      const matches = line.match(functionNameRegex);
      const functionName = matches && matches[1] ? matches[1] : void 0;
      const locationParts = extractLocation(line.replace(functionNameRegex, ""));
      return {
        function: functionName,
        file: locationParts[0],
        line: locationParts[1] ? +locationParts[1] : void 0,
        col: locationParts[2] ? +locationParts[2] : void 0,
        raw: line
      };
    }
  });
}
function parseOpera(e, options) {
  if (!e.stacktrace || e.message.includes("\n") && e.message.split("\n").length > e.stacktrace.split("\n").length) return parseOpera9(e);
  else if (!e.stack) return parseOpera10(e);
  else return parseOpera11(e, options);
}
function parseOpera9(e, options) {
  const lineRE = /Line (\d+).*script (?:in )?(\S+)/i;
  const lines = e.message.split("\n");
  const result = [];
  for (let i = 2, len = lines.length; i < len; i += 2) {
    const match = lineRE.exec(lines[i]);
    if (match) result.push({
      file: match[2],
      line: +match[1],
      raw: lines[i]
    });
  }
  return applySlice(result, options);
}
function parseOpera10(e, options) {
  const lineRE = /Line (\d+).*script (?:in )?(\S+)(?:: In function (\S+))?$/i;
  const lines = e.stacktrace.split("\n");
  const result = [];
  for (let i = 0, len = lines.length; i < len; i += 2) {
    const match = lineRE.exec(lines[i]);
    if (match) result.push({
      function: match[3] || void 0,
      file: match[2],
      line: match[1] ? +match[1] : void 0,
      raw: lines[i]
    });
  }
  return applySlice(result, options);
}
function parseOpera11(error, options) {
  return applySlice(error.stack.split("\n").filter((line) => {
    return !!line.match(FIREFOX_SAFARI_STACK_REGEXP) && !line.match(/^Error created at/);
  }), options).map((line) => {
    const tokens = line.split("@");
    const locationParts = extractLocation(tokens.pop());
    const functionCall = tokens.shift() || "";
    const functionName = functionCall.replace(/<anonymous function(: (\w+))?>/, "$2").replace(/\([^)]*\)/g, "") || void 0;
    let argsRaw;
    if (/\([^)]*\)/.test(functionCall)) argsRaw = functionCall.replace(/^[^(]+\(([^)]*)\)$/, "$1");
    return {
      function: functionName,
      args: argsRaw === void 0 || argsRaw === "[arguments not available]" ? void 0 : argsRaw.split(","),
      file: locationParts[0],
      line: locationParts[1] ? +locationParts[1] : void 0,
      col: locationParts[2] ? +locationParts[2] : void 0,
      raw: line
    };
  });
}
function stackframesLiteToStackframes(liteStackframes) {
  return liteStackframes.map((liteStackframe) => {
    return {
      functionName: liteStackframe.function,
      args: liteStackframe.args,
      fileName: liteStackframe.file,
      lineNumber: liteStackframe.line,
      columnNumber: liteStackframe.col,
      source: liteStackframe.raw
    };
  });
}
function parse(error, options) {
  return stackframesLiteToStackframes(parse$1(error, options));
}
var _excluded = ["alias"];
function validateRelativePath(src, stackTrace) {
  if (path.isAbsolute(src)) throw new TemplateError(`Invalid source path "${src}": absolute paths are not allowed. Use a relative path within the context directory.`, stackTrace);
  const normalized = path.normalize(src);
  if (normalized === ".." || normalized.startsWith(".." + path.sep)) throw new TemplateError(`Invalid source path "${src}": path escapes the context directory. The path must stay within the context directory.`, stackTrace);
}
function validateNameOrIdWithoutTag(nameOrId) {
  if (nameOrId === "" || nameOrId === "." || nameOrId === "..") throw new InvalidArgumentError(`Invalid template name or ID '${nameOrId}'.`);
  if (nameOrId.includes(":")) throw new InvalidArgumentError(`Expected a template name or ID without a tag, got '${nameOrId}'. To read the build a tag points at, pass the tag to Template.listBuilds(nameOrId, { tags: [tag] }).`);
}
function isTemplateNotFound(error) {
  var _error$message;
  return (error === null || error === void 0 ? void 0 : error.code) === 404 && !((_error$message = error.message) === null || _error$message === void 0 ? void 0 : _error$message.startsWith("validation error:"));
}
function normalizeBuildArguments(nameOrOptions, options) {
  let name;
  let buildOptions;
  if (typeof nameOrOptions === "string") {
    name = nameOrOptions;
    buildOptions = options !== null && options !== void 0 ? options : {};
  } else {
    const { alias } = nameOrOptions, restOpts = _objectWithoutProperties(nameOrOptions, _excluded);
    name = alias;
    buildOptions = restOpts;
  }
  if (!name || name.length === 0) throw new TemplateError("Name must be provided");
  return {
    name,
    buildOptions
  };
}
function readDockerignore(contextPath) {
  const dockerignorePath = path.join(contextPath, ".dockerignore");
  if (!fs.existsSync(dockerignorePath)) return [];
  return fs.readFileSync(dockerignorePath, "utf-8").replace(/^\uFEFF/, "").split("\n").filter((line) => !line.startsWith("#")).map((line) => line.trim()).filter((line) => line);
}
function normalizePath(path2) {
  return path2.replace(/\\/g, "/");
}
function normalizeIgnorePattern(pattern, contextPath) {
  let trimmed = pattern.trim();
  const negated = trimmed.startsWith("!");
  if (negated) trimmed = trimmed.slice(1).trim();
  if (path.isAbsolute(trimmed)) {
    const relative = path.relative(contextPath, trimmed);
    if (relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) trimmed = relative;
  }
  return (negated ? "!" : "") + trimmed;
}
function createIgnoreMatcher(ignorePatterns, contextPath) {
  const absoluteContextPath = path.resolve(contextPath);
  let matcher;
  try {
    matcher = new PatternMatcher(ignorePatterns.map((pattern) => normalizeIgnorePattern(pattern, absoluteContextPath)), { backslashIsSeparator: path.sep === "\\" });
  } catch (err) {
    throw new TemplateError(err.message);
  }
  const ignored = (p) => {
    const relativePath = p.relativePosix();
    return relativePath !== "" && matcher.matches(relativePath);
  };
  return {
    ignored,
    childrenIgnored: (p) => ignored(p) && !matcher.mayMatchUnder(p.relativePosix())
  };
}
async function getAllFilesInPath(src, contextPath, ignorePatterns, includeDirectories = true) {
  const { glob } = await dynamicImport("glob");
  const files = /* @__PURE__ */ new Map();
  const ignore = createIgnoreMatcher(ignorePatterns, contextPath);
  const globFiles = await glob(src, {
    ignore,
    withFileTypes: true,
    dot: true,
    cwd: contextPath
  });
  const depth = (p) => {
    const relativePath = p.relativePosix();
    return relativePath === "" ? 0 : relativePath.split("/").length;
  };
  globFiles.sort((a, b) => depth(a) - depth(b));
  const walkedDirs = /* @__PURE__ */ new Set();
  const isUnderWalkedDir = (relativePath) => {
    if (walkedDirs.has("")) return true;
    for (let parent = path.posix.dirname(relativePath); parent !== "." && parent !== "/"; parent = path.posix.dirname(parent)) if (walkedDirs.has(parent)) return true;
    return false;
  };
  for (const file of globFiles) {
    if (isUnderWalkedDir(file.relativePosix())) continue;
    if (file.isDirectory()) {
      walkedDirs.add(file.relativePosix());
      if (includeDirectories) files.set(file.fullpath(), file);
      (await glob(normalizePath(path.join(file.relative() || ".", "**/*")), {
        ignore,
        withFileTypes: true,
        dot: true,
        cwd: contextPath
      })).forEach((f) => files.set(f.fullpath(), f));
    } else files.set(file.fullpath(), file);
  }
  return Array.from(files.values()).sort((a, b) => a.fullpath() < b.fullpath() ? -1 : a.fullpath() > b.fullpath() ? 1 : 0);
}
var HASH_CHUNK_SIZE = 1048576;
function hashFileContent(hash, filePath, buffer) {
  const fd = fs.openSync(filePath, "r");
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytesRead));
  } finally {
    fs.closeSync(fd);
  }
}
async function calculateFilesHash(src, dest, contextPath, ignorePatterns, resolveSymlinks, stackTrace) {
  const srcPath = path.join(contextPath, src);
  const hash = crypto$1.createHash("sha256");
  const content = `COPY ${src} ${dest}`;
  hash.update(content);
  const files = await getAllFilesInPath(src, contextPath, ignorePatterns, true);
  if (files.length === 0) {
    const error = /* @__PURE__ */ new Error(`No files found in ${srcPath}`);
    if (stackTrace) error.stack = stackTrace;
    throw error;
  }
  const hashStats = (stats) => {
    hash.update(stats.mode.toString());
    if (!stats.isDirectory()) hash.update(stats.size.toString());
  };
  const chunkBuffer = Buffer.allocUnsafe(HASH_CHUNK_SIZE);
  for (const file of files) {
    const relativePath = file.relativePosix();
    hash.update(relativePath);
    if (file.isSymbolicLink()) {
      const stats2 = fs.statSync(file.fullpath(), { throwIfNoEntry: false });
      if (!(resolveSymlinks && ((stats2 === null || stats2 === void 0 ? void 0 : stats2.isFile()) || (stats2 === null || stats2 === void 0 ? void 0 : stats2.isDirectory())))) {
        hashStats(fs.lstatSync(file.fullpath()));
        const content2 = fs.readlinkSync(file.fullpath());
        hash.update(content2);
        continue;
      }
    }
    const stats = fs.statSync(file.fullpath());
    hashStats(stats);
    if (stats.isFile()) hashFileContent(hash, file.fullpath(), chunkBuffer);
  }
  return hash.digest("hex");
}
function frameFileToPath(fileName) {
  return fileName.startsWith("file:") ? url.fileURLToPath(fileName) : fileName;
}
function isUserFile(fileName, sdkDir) {
  if (fileName.startsWith("node:") || fileName === "native") return false;
  try {
    const relative = path.relative(sdkDir, path.dirname(frameFileToPath(fileName)));
    return relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative));
  } catch (_unused) {
    return false;
  }
}
function captureUserFrames() {
  var _frames$;
  const frames = parse(/* @__PURE__ */ new Error(), { allowEmpty: true });
  const ownFile = (_frames$ = frames[0]) === null || _frames$ === void 0 ? void 0 : _frames$.fileName;
  if (!ownFile) return {
    frames,
    userFrameIndex: -1
  };
  const sdkDir = path.dirname(frameFileToPath(ownFile));
  return {
    frames,
    userFrameIndex: frames.findIndex((frame) => frame.fileName !== void 0 && isUserFile(frame.fileName, sdkDir))
  };
}
function getCallerFrame() {
  const { frames, userFrameIndex } = captureUserFrames();
  if (userFrameIndex === -1) return;
  return frames.slice(userFrameIndex).map((frame) => frame.source).filter((source) => source !== void 0).join("\n");
}
function getCallerDirectory() {
  const { frames, userFrameIndex } = captureUserFrames();
  const fileName = userFrameIndex === -1 ? void 0 : frames[userFrameIndex].fileName;
  if (!fileName) return;
  return path.dirname(frameFileToPath(fileName));
}
function padOctal(mode) {
  return mode.toString(8).padStart(4, "0");
}
async function spoolTarArchive(fileName, fileContextPath, ignorePatterns, resolveSymlinks, gzip) {
  const { create: create2 } = await dynamicImport("tar");
  const filePaths = (await getAllFilesInPath(fileName, fileContextPath, ignorePatterns, true)).map((file) => file.relativePosix());
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "e2b-template-"));
  const tarPath = path.join(tmpDir, "context.tar.gz");
  const cleanup = () => fs.promises.rm(tmpDir, {
    recursive: true,
    force: true
  }).catch(() => {
  });
  let entryError;
  try {
    await create2({
      gzip,
      cwd: fileContextPath,
      follow: resolveSymlinks,
      noDirRecurse: true,
      file: tarPath,
      onwarn: (code, message, data) => {
        if (code === "TAR_ENTRY_ERROR" && !entryError) entryError = data instanceof Error ? data : new Error(message);
      }
    }, filePaths);
    if (entryError) throw entryError;
    const { size } = await fs.promises.stat(tarPath);
    return {
      path: tarPath,
      size,
      cleanup
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
function getBuildStepIndex(step, stackTracesLength) {
  if (step === "base") return 0;
  if (step === "finalize") return stackTracesLength - 1;
  return Number(step);
}
function readGCPServiceAccountJSON(contextPath, pathOrContent) {
  if (typeof pathOrContent === "string") return fs.readFileSync(path.join(contextPath, pathOrContent), "utf-8");
  return JSON.stringify(pathOrContent);
}
var TEMPLATE_BUILD_STATUSES = [
  "building",
  "waiting",
  "ready",
  "error"
];
function convertTemplateInfo(template) {
  var _template$isDefault;
  return _objectSpread2(_objectSpread2(_objectSpread2(_objectSpread2({
    templateId: template.templateID,
    buildId: template.buildID,
    names: template.names
  }, template.description && { description: template.description }), {}, {
    public: template.public,
    isDefault: (_template$isDefault = template.isDefault) !== null && _template$isDefault !== void 0 ? _template$isDefault : false,
    buildStatus: template.buildStatus,
    cpuCount: template.cpuCount
  }, template.maxCpuCount != null && { maxCpuCount: template.maxCpuCount }), {}, { memoryMB: template.memoryMB }, template.maxMemoryMB != null && { maxMemoryMB: template.maxMemoryMB }), {}, {
    diskSizeMB: template.diskSizeMB,
    envdVersion: template.envdVersion,
    buildCount: template.buildCount,
    spawnCount: template.spawnCount,
    createdAt: new Date(template.createdAt),
    updatedAt: new Date(template.updatedAt)
  }, template.lastSpawnedAt && { lastSpawnedAt: new Date(template.lastSpawnedAt) });
}
function convertTemplateBuildInfo(build) {
  return _objectSpread2(_objectSpread2(_objectSpread2(_objectSpread2(_objectSpread2({
    buildId: build.buildID,
    status: build.status,
    cpuCount: build.cpuCount
  }, build.maxCpuCount != null && { maxCpuCount: build.maxCpuCount }), {}, { memoryMB: build.memoryMB }, build.maxMemoryMB != null && { maxMemoryMB: build.maxMemoryMB }), build.diskSizeMB != null && { diskSizeMB: build.diskSizeMB }), build.envdVersion != null && { envdVersion: build.envdVersion }), {}, {
    createdAt: new Date(build.createdAt),
    updatedAt: new Date(build.updatedAt)
  }, build.finishedAt && { finishedAt: new Date(build.finishedAt) });
}
function convertTemplateBuildWithTags(build) {
  return _objectSpread2(_objectSpread2({}, convertTemplateBuildInfo(build)), {}, { tags: build.tags });
}
function convertTemplateDetail(template) {
  return _objectSpread2(_objectSpread2(_objectSpread2({
    templateId: template.templateID,
    names: template.names
  }, template.description && { description: template.description }), {}, {
    public: template.public,
    isDefault: template.isDefault,
    buildStatus: template.buildStatus
  }, template.defaultBuild && { defaultBuild: convertTemplateBuildInfo(template.defaultBuild) }), {}, {
    buildCount: template.buildCount,
    spawnCount: template.spawnCount,
    createdAt: new Date(template.createdAt),
    updatedAt: new Date(template.updatedAt)
  }, template.lastSpawnedAt && { lastSpawnedAt: new Date(template.lastSpawnedAt) });
}
async function requestBuild(client, { name, tags, cpuCount, maxCpuCount, memoryMB, maxMemoryMB, minFreeDiskMb }, signal) {
  const requestBuildRes = await client.api.POST("/v3/templates", {
    body: {
      name,
      tags,
      cpuCount,
      maxCpuCount,
      memoryMB,
      maxMemoryMB,
      minFreeDiskMb
    },
    signal
  });
  const error = handleApiError(requestBuildRes, BuildError);
  if (error) throw error;
  if (!requestBuildRes.data) throw new BuildError("Failed to request build");
  return requestBuildRes.data;
}
async function getFileUploadLink(client, { templateID, filesHash }, stackTrace, signal) {
  const fileUploadLinkRes = await client.api.GET("/templates/{templateID}/files/{hash}", {
    params: { path: {
      templateID,
      hash: filesHash
    } },
    signal
  });
  const error = handleApiError(fileUploadLinkRes, FileUploadError, stackTrace);
  if (error) throw error;
  if (!fileUploadLinkRes.data) throw new FileUploadError("Failed to get file upload link", stackTrace);
  return fileUploadLinkRes.data;
}
async function uploadFile(options, stackTrace, abortOpts) {
  const { fileName, url: url2, headers, fileContextPath, ignorePatterns, resolveSymlinks, gzip, proxy, httpVersion } = options;
  const proxyFetch = proxy ? createApiFetch({
    proxy,
    httpVersion
  }) : void 0;
  let cleanup;
  try {
    var _abortOpts$requestTim;
    const tar = await spoolTarArchive(fileName, fileContextPath, ignorePatterns, resolveSymlinks, gzip);
    cleanup = tar.cleanup;
    const signal = buildRequestSignal((_abortOpts$requestTim = abortOpts === null || abortOpts === void 0 ? void 0 : abortOpts.requestTimeoutMs) !== null && _abortOpts$requestTim !== void 0 ? _abortOpts$requestTim : FILE_UPLOAD_TIMEOUT_MS, abortOpts === null || abortOpts === void 0 ? void 0 : abortOpts.signal);
    const res = await putFileStream(url2, tar.path, tar.size, signal, headers, proxyFetch);
    if (!res.ok) throw new FileUploadError(`Failed to upload file: ${res.statusText}`, stackTrace);
  } catch (error) {
    if (error instanceof FileUploadError || error instanceof InvalidArgumentError) throw error;
    throw new FileUploadError(`Failed to upload file: ${error}`, stackTrace);
  } finally {
    await (cleanup === null || cleanup === void 0 ? void 0 : cleanup());
  }
}
async function putFileStream(url2, filePath, size, signal, headers, proxyFetch) {
  var _ref, _await$loadUndici;
  return await ((_ref = proxyFetch !== null && proxyFetch !== void 0 ? proxyFetch : (_await$loadUndici = await loadUndici()) === null || _await$loadUndici === void 0 ? void 0 : _await$loadUndici.fetch) !== null && _ref !== void 0 ? _ref : fetch)(url2, {
    method: "PUT",
    body: stream.Readable.toWeb(fs.createReadStream(filePath)),
    headers: _objectSpread2(_objectSpread2({}, Object.fromEntries(Object.entries(headers !== null && headers !== void 0 ? headers : {}).filter(([name]) => name.toLowerCase() !== "content-length"))), {}, { "Content-Length": size.toString() }),
    duplex: "half",
    signal
  });
}
async function triggerBuild(client, { templateID, buildID, template }, signal) {
  const error = handleApiError(await client.api.POST("/v2/templates/{templateID}/builds/{buildID}", {
    params: { path: {
      templateID,
      buildID
    } },
    body: template,
    signal
  }), BuildError);
  if (error) throw error;
}
function mapLogEntry(entry) {
  return new LogEntry(new Date(entry.timestamp), entry.level, entry.message);
}
function mapBuildStatusReason(reason) {
  var _reason$logEntries;
  if (!reason) return;
  return {
    message: reason.message,
    step: reason.step,
    logEntries: ((_reason$logEntries = reason.logEntries) !== null && _reason$logEntries !== void 0 ? _reason$logEntries : []).map(mapLogEntry)
  };
}
async function getBuildStatus(client, { templateID, buildID, logsOffset }, signal) {
  const buildStatusRes = await client.api.GET("/templates/{templateID}/builds/{buildID}/status", {
    params: {
      path: {
        templateID,
        buildID
      },
      query: { logsOffset }
    },
    signal
  });
  const error = handleApiError(buildStatusRes, BuildError);
  if (error) throw error;
  if (!buildStatusRes.data) throw new BuildError("Failed to get build status");
  return {
    buildID: buildStatusRes.data.buildID,
    templateID: buildStatusRes.data.templateID,
    status: buildStatusRes.data.status,
    logEntries: buildStatusRes.data.logEntries.map(mapLogEntry),
    logs: buildStatusRes.data.logs,
    reason: mapBuildStatusReason(buildStatusRes.data.reason)
  };
}
async function checkAliasExists(client, { alias }, signal) {
  const aliasRes = await client.api.GET("/templates/aliases/{alias}", {
    params: { path: { alias } },
    signal
  });
  if (aliasRes.response.status === 404) return false;
  if (aliasRes.response.status === 403) return true;
  const error = handleApiError(aliasRes, TemplateError);
  if (error) throw error;
  return aliasRes.data !== void 0;
}
async function waitForBuildFinish(client, { templateID, buildID, onBuildLogs, logsRefreshFrequency, stackTraces, signal, requestTimeoutMs }) {
  let logsOffset = 0;
  let status = "building";
  const pollStatus = async () => {
    const buildStatus = await getBuildStatus(client, {
      templateID,
      buildID,
      logsOffset
    }, buildRequestSignal(requestTimeoutMs, signal));
    logsOffset += buildStatus.logEntries.length;
    buildStatus.logEntries.forEach((logEntry) => onBuildLogs === null || onBuildLogs === void 0 ? void 0 : onBuildLogs(logEntry));
    return buildStatus;
  };
  while (status === "building" || status === "waiting") {
    signal === null || signal === void 0 || signal.throwIfAborted();
    const buildStatus = await pollStatus();
    status = buildStatus.status;
    switch (status) {
      case "ready":
      case "error": {
        var _buildStatus$reason, _buildStatus$reason$m, _buildStatus$reason2;
        let tailStatus = buildStatus;
        while (tailStatus.logEntries.length > 0) {
          signal === null || signal === void 0 || signal.throwIfAborted();
          tailStatus = await pollStatus();
        }
        if (status === "ready") return;
        let stackError;
        if (((_buildStatus$reason = buildStatus.reason) === null || _buildStatus$reason === void 0 ? void 0 : _buildStatus$reason.step) !== void 0) stackError = stackTraces[getBuildStepIndex(buildStatus.reason.step, stackTraces.length)];
        throw new BuildError((_buildStatus$reason$m = buildStatus === null || buildStatus === void 0 || (_buildStatus$reason2 = buildStatus.reason) === null || _buildStatus$reason2 === void 0 ? void 0 : _buildStatus$reason2.message) !== null && _buildStatus$reason$m !== void 0 ? _buildStatus$reason$m : "Unknown error", stackError);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, logsRefreshFrequency));
  }
  throw new BuildError("Unknown build error occurred.");
}
async function assignTags(client, { targetName, tags }, signal) {
  const res = await client.api.POST("/templates/tags", {
    body: {
      target: targetName,
      tags
    },
    signal
  });
  const error = handleApiError(res, TemplateError);
  if (error) throw error;
  if (!res.data) throw new TemplateError("Failed to assign tags");
  return {
    buildId: res.data.buildID,
    tags: res.data.tags
  };
}
async function removeTags(client, { name, tags }, signal) {
  const error = handleApiError(await client.api.DELETE("/templates/tags", {
    body: {
      name,
      tags
    },
    signal
  }), TemplateError);
  if (error) throw error;
}
async function getTemplateTags(client, { templateID }, signal) {
  const res = await client.api.GET("/templates/{templateID}/tags", {
    params: { path: { templateID } },
    signal
  });
  const error = handleApiError(res, TemplateError);
  if (error) throw error;
  if (!res.data) throw new TemplateError("Failed to get template tags");
  return res.data.map((item) => ({
    tag: item.tag,
    buildId: item.buildID,
    createdAt: new Date(item.createdAt)
  }));
}
async function getTemplateInfo(client, { templateID }, signal) {
  const res = await client.api.GET("/v2/templates/{templateID}", {
    params: { path: { templateID } },
    signal
  });
  if (isTemplateNotFound(res.error)) throw new TemplateNotFoundError(`Template '${templateID}' not found`);
  const error = handleApiError(res, TemplateError);
  if (error) throw error;
  if (!res.data) throw new TemplateError("Failed to get template info");
  return convertTemplateDetail(res.data);
}
async function deleteTemplate(client, { templateID }, signal) {
  const res = await client.api.DELETE("/templates/{templateID}", {
    params: { path: { templateID } },
    signal
  });
  if (res.response.status === 404) return false;
  const error = handleApiError(res, TemplateError);
  if (error) throw error;
  return true;
}
var SNAPSHOT_MODES = ["full", "filesystem"];
function snapshotMemory(field, mode, keepMemory) {
  if (mode != null && keepMemory != null) throw new InvalidArgumentError(`Pass either ${field} or the deprecated keepMemory, not both.`);
  if (mode == null) return keepMemory !== null && keepMemory !== void 0 ? keepMemory : void 0;
  if (!SNAPSHOT_MODES.includes(mode)) throw new InvalidArgumentError(`${field} must be one of: ${SNAPSHOT_MODES.join(", ")} (got ${JSON.stringify(mode)}).`);
  return mode === "full";
}
function pausedRetentionToSeconds(field, retentionMs) {
  if (typeof retentionMs !== "number" || !Number.isInteger(retentionMs) || retentionMs % 1e3 !== 0) throw new InvalidArgumentError(`${field} must be a whole number of seconds, in milliseconds (got ${formatRetention(retentionMs)}).`);
  return retentionMs / 1e3;
}
function formatRetention(value) {
  return typeof value === "number" ? String(value) : JSON.stringify(value);
}
var MAX_FORK_COUNT = 20;
function validateForkCount(count) {
  if (count === void 0) return;
  if (!Number.isInteger(count) || count < 1 || count > MAX_FORK_COUNT) throw new InvalidArgumentError(`count must be an integer between 1 and ${MAX_FORK_COUNT}`);
}
function toSandboxCreateResponse(sandbox) {
  return {
    sandboxId: sandbox.sandboxID,
    sandboxDomain: sandbox.domain || void 0,
    envdVersion: sandbox.envdVersion,
    envdAccessToken: sandbox.envdAccessToken,
    trafficAccessToken: sandbox.trafficAccessToken || void 0
  };
}
function resolveNetworkSelector(selector, rules) {
  if (selector === void 0) return;
  if (typeof selector === "function") return selector({
    allTraffic: ALL_TRAFFIC,
    rules
  });
  return selector;
}
function buildTransformContext(tokenNames, { validate }) {
  return { iam: { tokens: iamTokenPlaceholders(tokenNames, { validate }) } };
}
function isPlainObject(value) {
  if (typeof value !== "object" || value === null) return false;
  const proto2 = Object.getPrototypeOf(value);
  return proto2 === Object.prototype || proto2 === null;
}
function describeValue(value) {
  var _value$constructor$na, _value$constructor;
  if (value === null) return "null";
  if (typeof value !== "object") return typeof value;
  return Array.isArray(value) ? "array" : (_value$constructor$na = (_value$constructor = value.constructor) === null || _value$constructor === void 0 ? void 0 : _value$constructor.name) !== null && _value$constructor$na !== void 0 ? _value$constructor$na : "object";
}
function resolveRulesForBody(rules, ctx) {
  const out = {};
  for (const [host, hostRules] of rules) out[host] = hostRules.map((rule) => {
    if (rule.transform == null) return {};
    if (typeof rule.transform !== "function") return { transform: rule.transform };
    const transform = rule.transform(ctx);
    if (typeof (transform === null || transform === void 0 ? void 0 : transform.then) === "function") {
      Promise.resolve(transform).catch(() => {
      });
      throw new InvalidArgumentError(`Network transform callback for '${host}' must be synchronous, it returned a promise. Resolve the value before creating the sandbox.`);
    }
    if (!isPlainObject(transform)) throw new InvalidArgumentError(`Network transform callback for '${host}' must return a transform object, got ${describeValue(transform)}.`);
    return { transform };
  });
  return out;
}
function buildEgressProxyBody(egressProxy) {
  if (!isPlainObject(egressProxy) || typeof egressProxy.address !== "string") throw new InvalidArgumentError(`network egressProxy must be an object with a string 'address' (e.g. 'proxy.example.com:1080').`);
  const tls = egressProxy.tls;
  if (tls != null && typeof tls !== "boolean" && !isPlainObject(tls)) throw new InvalidArgumentError("network egressProxy tls must be a boolean or an object.");
  if (isPlainObject(tls) && Object.prototype.hasOwnProperty.call(tls, "enabled")) throw new InvalidArgumentError("network egressProxy tls takes no 'enabled'; pass tls: true or tls: false instead.");
  const tlsBody = tls === true ? { enabled: true } : tls != null && typeof tls === "object" ? _objectSpread2(_objectSpread2({ enabled: true }, tls.serverName != null ? { serverName: tls.serverName } : {}), tls.caCert != null ? { caCert: tls.caCert } : {}) : void 0;
  return _objectSpread2(_objectSpread2(_objectSpread2({ address: egressProxy.address }, egressProxy.username != null ? { username: egressProxy.username } : {}), egressProxy.password != null ? { password: egressProxy.password } : {}), tlsBody !== void 0 ? { tls: tlsBody } : {});
}
function buildNetworkEgress(network, transformContext) {
  var _network$rules;
  const rules = network.rules instanceof Map ? network.rules : new Map(Object.entries((_network$rules = network.rules) !== null && _network$rules !== void 0 ? _network$rules : {}));
  const allowOut = resolveNetworkSelector(network.allowOut, rules);
  const denyOut = resolveNetworkSelector(network.denyOut, rules);
  return _objectSpread2(_objectSpread2(_objectSpread2(_objectSpread2(_objectSpread2({}, allowOut !== void 0 ? { allowOut } : {}), denyOut !== void 0 ? { denyOut } : {}), network.egressProxy != null ? { egressProxy: buildEgressProxyBody(network.egressProxy) } : {}), network.dnsServers != null ? { dnsServers: [...network.dnsServers] } : {}), network.rules !== void 0 ? { rules: resolveRulesForBody(rules, transformContext) } : {});
}
function fromApiEgressProxy(egressProxy) {
  var _egressProxy$tls;
  if (!egressProxy) return;
  return _objectSpread2(_objectSpread2({ address: egressProxy.address }, egressProxy.username !== void 0 ? { username: egressProxy.username } : {}), ((_egressProxy$tls = egressProxy.tls) === null || _egressProxy$tls === void 0 ? void 0 : _egressProxy$tls.enabled) === true ? { tls: egressProxy.tls.serverName !== void 0 ? { serverName: egressProxy.tls.serverName } : {} } : {});
}
function buildNetworkBody(network, iam) {
  var _iam$tokens;
  if (!network) return;
  return _objectSpread2(_objectSpread2(_objectSpread2(_objectSpread2(_objectSpread2({}, buildNetworkEgress(network, buildTransformContext(Object.keys((_iam$tokens = iam === null || iam === void 0 ? void 0 : iam.tokens) !== null && _iam$tokens !== void 0 ? _iam$tokens : {}), { validate: true }))), network.allowPublicTraffic !== void 0 ? { allowPublicTraffic: network.allowPublicTraffic } : {}), network.exposeLocalhostPorts !== void 0 ? { exposeLocalhostPorts: network.exposeLocalhostPorts } : {}), network.maskRequestHost !== void 0 ? { maskRequestHost: network.maskRequestHost } : {}), network.httpsPorts !== void 0 ? { httpsPorts: network.httpsPorts } : {});
}
function buildIamBody(iam) {
  var _iam$tokens2;
  const tokens = {};
  for (const [name, token] of Object.entries((_iam$tokens2 = iam === null || iam === void 0 ? void 0 : iam.tokens) !== null && _iam$tokens2 !== void 0 ? _iam$tokens2 : {})) {
    if (!token) continue;
    if (typeof token.audience !== "string" || typeof token.tokenType !== "string") throw new InvalidArgumentError(`iam token '${name}' must have string 'audience' and 'tokenType' properties.`);
    validateIamTokenName(name);
    tokens[name] = {
      audience: token.audience,
      tokenType: token.tokenType
    };
  }
  if (Object.keys(tokens).length === 0) return;
  return { tokens };
}
function buildNetworkUpdateBody(network) {
  return _objectSpread2(_objectSpread2({}, buildNetworkEgress(network, buildTransformContext([], { validate: false }))), network.allowInternetAccess !== void 0 ? { allow_internet_access: network.allowInternetAccess } : {});
}
var SandboxApi = class extends ClientFactory {
  constructor() {
    super();
  }
  /**
  * Kill the sandbox specified by sandbox ID.
  *
  * @param sandboxId sandbox ID.
  * @param opts connection options.
  *
  * @returns `true` if the sandbox was found and killed, `false` otherwise.
  */
  static async kill(sandboxId, opts) {
    const apiOpts = this.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    if (config.debug) return true;
    const res = await new ApiClient(config).api.DELETE("/sandboxes/{sandboxID}", {
      params: { path: { sandboxID: sandboxId } },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) return false;
    const err = handleApiError(res);
    if (err) throw err;
    return true;
  }
  /**
  * Get sandbox information like sandbox ID, template, metadata, started at/end at date.
  *
  * @param sandboxId sandbox ID.
  * @param opts connection options.
  *
  * @returns sandbox information.
  */
  static async getInfo(sandboxId, opts) {
    var _this2 = this;
    var _res$data$metadata, _res$data$allowIntern, _res$data$network$rul, _res$data$network$all, _res$data$network$exp, _res$data$volumeMount;
    const apiOpts = _this2.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.GET("/sandboxes/{sandboxID}", {
      params: { path: { sandboxID: sandboxId } },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) throw new SandboxNotFoundError(`Sandbox ${sandboxId} not found`);
    const err = handleApiError(res);
    if (err) throw err;
    if (!res.data) throw new Error("Sandbox not found");
    return _objectSpread2(_objectSpread2({
      sandboxId: res.data.sandboxID,
      templateId: res.data.templateID
    }, res.data.alias && { name: res.data.alias }), {}, {
      metadata: (_res$data$metadata = res.data.metadata) !== null && _res$data$metadata !== void 0 ? _res$data$metadata : {},
      allowInternetAccess: (_res$data$allowIntern = res.data.allowInternetAccess) !== null && _res$data$allowIntern !== void 0 ? _res$data$allowIntern : void 0,
      envdVersion: res.data.envdVersion,
      startedAt: new Date(res.data.startedAt),
      endAt: new Date(res.data.endAt),
      state: res.data.state,
      cpuCount: res.data.cpuCount,
      memoryMB: res.data.memoryMB,
      network: res.data.network ? _objectSpread2(_objectSpread2({
        allowOut: res.data.network.allowOut,
        denyOut: res.data.network.denyOut,
        rules: (_res$data$network$rul = res.data.network.rules) !== null && _res$data$network$rul !== void 0 ? _res$data$network$rul : void 0,
        egressProxy: fromApiEgressProxy(res.data.network.egressProxy)
      }, res.data.network.dnsServers !== void 0 ? { dnsServers: res.data.network.dnsServers } : {}), {}, {
        allowPublicTraffic: (_res$data$network$all = res.data.network.allowPublicTraffic) !== null && _res$data$network$all !== void 0 ? _res$data$network$all : void 0,
        exposeLocalhostPorts: (_res$data$network$exp = res.data.network.exposeLocalhostPorts) !== null && _res$data$network$exp !== void 0 ? _res$data$network$exp : void 0,
        maskRequestHost: res.data.network.maskRequestHost,
        httpsPorts: res.data.network.httpsPorts
      }) : void 0,
      lifecycle: res.data.lifecycle ? _objectSpread2({
        onTimeout: res.data.lifecycle.onTimeout,
        autoResume: res.data.lifecycle.autoResume
      }, res.data.pausedRetentionSeconds != null ? { pausedRetentionMs: res.data.pausedRetentionSeconds * 1e3 } : {}) : void 0,
      sandboxDomain: res.data.domain || void 0,
      volumeMounts: (_res$data$volumeMount = res.data.volumeMounts) !== null && _res$data$volumeMount !== void 0 ? _res$data$volumeMount : [],
      envdUnresponsiveAtPause: res.data.envdUnresponsiveAtPause || void 0,
      pausedExpiresAt: res.data.expiresAt ? new Date(res.data.expiresAt) : void 0
    });
  }
  /**
  * @deprecated Use {@link Sandbox.getInfo} instead.
  *
  * @param sandboxId sandbox ID.
  * @param opts connection options.
  *
  * @returns sandbox information.
  */
  static async getFullInfo(sandboxId, opts) {
    return await this.getInfo(sandboxId, opts);
  }
  /**
  * Get the metrics of the sandbox.
  *
  * @param sandboxId sandbox ID.
  * @param opts sandbox metrics options.
  *
  * @returns  List of sandbox metrics containing CPU, memory and disk usage information.
  */
  static async getMetrics(sandboxId, opts) {
    var _this4 = this;
    var _res$data$map, _res$data;
    const apiOpts = _this4.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    if (config.debug) return [];
    const client = new ApiClient(config);
    const start = (apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.start) ? Math.round(apiOpts.start.getTime() / 1e3) : void 0;
    const end = (apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.end) ? Math.round(apiOpts.end.getTime() / 1e3) : void 0;
    const res = await client.api.GET("/sandboxes/{sandboxID}/metrics", {
      params: {
        path: { sandboxID: sandboxId },
        query: {
          start,
          end
        }
      },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) throw new SandboxNotFoundError(`Sandbox ${sandboxId} not found`);
    const err = handleApiError(res);
    if (err) throw err;
    return (_res$data$map = (_res$data = res.data) === null || _res$data === void 0 ? void 0 : _res$data.map((metric) => ({
      timestamp: new Date(metric.timestamp),
      cpuUsedPct: metric.cpuUsedPct,
      cpuCount: metric.cpuCount,
      memUsed: metric.memUsed,
      memTotal: metric.memTotal,
      memCache: metric.memCache,
      diskUsed: metric.diskUsed,
      diskTotal: metric.diskTotal
    }))) !== null && _res$data$map !== void 0 ? _res$data$map : [];
  }
  /**
  * Set the timeout of the specified sandbox.
  * After the timeout expires the sandbox will be automatically killed.
  *
  * This method can extend or reduce the sandbox timeout set when creating the sandbox or from the last call to {@link Sandbox.setTimeout}.
  *
  * Maximum time a sandbox can be kept alive is 24 hours (86_400_000 milliseconds) for Pro users and 1 hour (3_600_000 milliseconds) for Hobby users.
  *
  * @param sandboxId sandbox ID.
  * @param timeoutMs timeout in **milliseconds**.
  * @param opts connection options.
  */
  static async setTimeout(sandboxId, timeoutMs, opts) {
    const apiOpts = this.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.POST("/sandboxes/{sandboxID}/timeout", {
      params: { path: { sandboxID: sandboxId } },
      body: { timeout: timeoutToSeconds(timeoutMs) },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) throw new SandboxNotFoundError(`Sandbox ${sandboxId} not found`);
    const err = handleApiError(res);
    if (err) throw err;
  }
  /**
  * Set how long the specified sandbox may stay paused and unused before it is
  * deleted, replacing the retention set on create or by an earlier call.
  *
  * For a paused sandbox the clock restarts: it is deleted `retentionMs` after
  * this call, or never when the retention is removed. A running sandbox keeps
  * the new retention for when its current run ends.
  *
  * @param sandboxId sandbox ID.
  * @param retentionMs paused retention in **milliseconds**, a whole number of
  * seconds from 1 hour (`3_600_000`) to 100 years (`3_153_600_000_000`), or
  * `null` to remove it.
  * @param opts connection options.
  *
  * @throws {@link InvalidArgumentError} if `retentionMs` is not a whole number
  * of seconds.
  * @throws {@link SandboxError} with `statusCode` 400 if `retentionMs` is
  * outside the range.
  * @throws {@link SandboxNotFoundError} if the sandbox does not exist.
  * @throws {@link SandboxError} with `statusCode` 409 while the sandbox is
  * changing state (pausing or resuming); retry once it settles.
  */
  static async setPausedRetention(sandboxId, retentionMs, opts) {
    var _this6 = this;
    if (retentionMs === void 0) throw new InvalidArgumentError("retentionMs is required; pass null to remove the paused retention.");
    const pausedRetentionSeconds = retentionMs === null ? null : pausedRetentionToSeconds("retentionMs", retentionMs);
    const apiOpts = _this6.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    if (config.debug) return;
    const res = await new ApiClient(config).api.PUT("/sandboxes/{sandboxID}/paused-retention", {
      params: { path: { sandboxID: sandboxId } },
      body: { pausedRetentionSeconds },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) throw new SandboxNotFoundError(`Sandbox ${sandboxId} not found`);
    const err = handleApiError(res);
    if (err) throw err;
  }
  /**
  * Update the network configuration of a running sandbox.
  *
  * Replaces the current egress configuration atomically — fields that are
  * omitted are cleared on the server.
  *
  * @param sandboxId sandbox ID.
  * @param network new network configuration.
  * @param opts connection options.
  */
  static async updateNetwork(sandboxId, network, opts) {
    const apiOpts = this.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.PUT("/sandboxes/{sandboxID}/network", {
      params: { path: { sandboxID: sandboxId } },
      body: buildNetworkUpdateBody(network),
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) throw new SandboxNotFoundError(`Sandbox ${sandboxId} not found`);
    const err = handleApiError(res);
    if (err) throw err;
  }
  /**
  * Pause the sandbox specified by sandbox ID.
  *
  * @param sandboxId sandbox ID.
  * @param opts pause options, including `mode` and connection options.
  *
  * @returns `true` if the sandbox got paused, `false` if the sandbox was already paused.
  */
  static async pause(sandboxId, opts) {
    const apiOpts = this.resolveOpts(opts);
    const memory = snapshotMemory("mode", apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.mode, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.keepMemory);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.POST("/sandboxes/{sandboxID}/pause", {
      params: { path: { sandboxID: sandboxId } },
      body: {
        memory,
        requireHealthyGuest: (apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.strict) ? true : void 0
      },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) throw new SandboxNotFoundError(`Sandbox ${sandboxId} not found`);
    if (res.response.status === 409) return false;
    const err = handleApiError(res);
    if (err) throw err;
    return true;
  }
  /**
  * @deprecated Use {@link SandboxApi.pause} instead.
  */
  static async betaPause(sandboxId, opts) {
    return this.pause(sandboxId, opts);
  }
  /**
  * Create a snapshot from a sandbox.
  *
  * The sandbox will be paused while the snapshot is being created.
  * The snapshot can be used to create new sandboxes with the same state.
  * The snapshot is a persistent image that survives sandbox deletion.
  *
  * @param sandboxId sandbox ID to create snapshot from.
  * @param opts snapshot creation options including optional name, `mode`
  * (`'filesystem'` takes a filesystem-only snapshot), and connection options.
  *
  * @throws {@link SandboxError} with `statusCode` 400 when `mode: 'filesystem'`
  * is requested but the feature is not enabled for the team
  * (`snapshot_filesystem_only_disabled`), and with `statusCode` 409 when the
  * sandbox's node runs an orchestrator that predates the option
  * (`snapshot_filesystem_only_unsupported_node`). A full memory snapshot
  * still works in both cases; for 409, pause and resume the sandbox and retry.
  *
  * @returns snapshot information including the snapshot name that can be used with Sandbox.create().
  */
  static async createSnapshot(sandboxId, opts) {
    var _this10 = this;
    var _names;
    const apiOpts = _this10.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.POST("/sandboxes/{sandboxID}/snapshots", {
      params: { path: { sandboxID: sandboxId } },
      body: _objectSpread2(_objectSpread2({}, (apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.name) ? { name: apiOpts.name } : {}), {}, { memory: snapshotMemory("mode", apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.mode) }),
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) throw new SandboxNotFoundError(`Sandbox ${sandboxId} not found`);
    const err = handleApiError(res);
    if (err) throw err;
    return {
      snapshotId: res.data.snapshotID,
      names: (_names = res.data.names) !== null && _names !== void 0 ? _names : []
    };
  }
  /**
  * List all snapshots.
  *
  * @param opts list options including filters and pagination.
  *
  * @returns paginator for listing snapshots.
  */
  static listSnapshots(opts) {
    return new SnapshotPaginator(this.resolveOpts(opts));
  }
  /**
  * Delete a snapshot.
  *
  * @param snapshotId snapshot ID.
  * @param opts connection options.
  *
  * @returns `true` if the snapshot was deleted, `false` if it was not found.
  */
  static async deleteSnapshot(snapshotId, opts) {
    const apiOpts = this.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    return deleteTemplate(new ApiClient(config), { templateID: snapshotId }, config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal));
  }
  static async createSandbox(template, timeoutMs, opts) {
    var _this12 = this;
    var _opts$lifecycle, _opts$lifecycle$autoR, _opts$lifecycle2, _opts$lifecycle$pause, _opts$lifecycle3;
    const idempotencyKey = resolveIdempotencyKey(opts === null || opts === void 0 ? void 0 : opts.idempotencyKey);
    const requestedOnTimeout = opts === null || opts === void 0 || (_opts$lifecycle = opts.lifecycle) === null || _opts$lifecycle === void 0 ? void 0 : _opts$lifecycle.onTimeout;
    const onTimeoutConfigured = requestedOnTimeout != null;
    const onTimeout = requestedOnTimeout !== null && requestedOnTimeout !== void 0 ? requestedOnTimeout : "kill";
    const action = typeof onTimeout === "string" ? onTimeout : onTimeout.action;
    const allowedActions = ["pause", "kill"];
    if (onTimeoutConfigured && !allowedActions.includes(action)) throw new InvalidArgumentError(`${typeof onTimeout === "string" ? "onTimeout" : "onTimeout.action"} must be one of: ${allowedActions.join(", ")} (got ${JSON.stringify(action)}).`);
    const pauseOpts = typeof onTimeout === "string" ? {} : onTimeout;
    const hasMode = "mode" in pauseOpts || "keepMemory" in pauseOpts;
    const autoResume = (_opts$lifecycle$autoR = opts === null || opts === void 0 || (_opts$lifecycle2 = opts.lifecycle) === null || _opts$lifecycle2 === void 0 ? void 0 : _opts$lifecycle2.autoResume) !== null && _opts$lifecycle$autoR !== void 0 ? _opts$lifecycle$autoR : void 0;
    if (hasMode && action !== "pause") throw new InvalidArgumentError("onTimeout.mode is only allowed when action is 'pause'.");
    const memory = snapshotMemory("onTimeout.mode", pauseOpts.mode, pauseOpts.keepMemory);
    if (autoResume && action !== "pause") throw new InvalidArgumentError("autoResume can only be true when onTimeout action is 'pause'.");
    if (memory === false && autoResume) throw new InvalidArgumentError("autoResume: true is not a valid value with mode: 'filesystem' - a filesystem-only snapshot cannot be auto-resumed by traffic and must be resumed explicitly using Sandbox.connect().");
    const requestedRetentionMs = (_opts$lifecycle$pause = opts === null || opts === void 0 || (_opts$lifecycle3 = opts.lifecycle) === null || _opts$lifecycle3 === void 0 ? void 0 : _opts$lifecycle3.pausedRetentionMs) !== null && _opts$lifecycle$pause !== void 0 ? _opts$lifecycle$pause : void 0;
    const pausedRetentionSeconds = requestedRetentionMs === void 0 ? void 0 : pausedRetentionToSeconds("lifecycle.pausedRetentionMs", requestedRetentionMs);
    const iam = buildIamBody(opts === null || opts === void 0 ? void 0 : opts.iam);
    const body = {
      templateID: template,
      metadata: opts === null || opts === void 0 ? void 0 : opts.metadata,
      mcp: opts === null || opts === void 0 ? void 0 : opts.mcp,
      envVars: opts === null || opts === void 0 ? void 0 : opts.envs,
      timeout: timeoutMs === void 0 ? void 0 : timeoutToSeconds(timeoutMs),
      cpuCount: opts === null || opts === void 0 ? void 0 : opts.cpuCount,
      memoryMB: opts === null || opts === void 0 ? void 0 : opts.memoryMB,
      allow_internet_access: opts === null || opts === void 0 ? void 0 : opts.allowInternetAccess,
      network: buildNetworkBody(opts === null || opts === void 0 ? void 0 : opts.network, iam),
      iam,
      autoPause: onTimeoutConfigured ? action === "pause" : void 0,
      autoPauseMemory: action === "pause" ? memory : void 0,
      autoResume: autoResume === void 0 ? void 0 : { enabled: autoResume },
      pausedRetentionSeconds
    };
    if (opts === null || opts === void 0 ? void 0 : opts.volumeMounts) body.volumeMounts = Object.entries(opts.volumeMounts).map(([mountPath, vol]) => ({
      name: typeof vol === "string" ? vol : vol.name,
      path: mountPath
    }));
    const apiOpts = _this12.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.POST("/v2/sandboxes", {
      body,
      params: idempotencyKey !== void 0 ? { header: { "Idempotency-Key": idempotencyKey } } : void 0,
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    const err = handleApiError(res);
    if (err) throw err;
    if (compareVersions(res.data.envdVersion, "0.1.0") < 0) {
      await _this12.kill(res.data.sandboxID, apiOpts);
      throw new TemplateError("You need to update the template to use the new SDK.");
    }
    return toSandboxCreateResponse(res.data);
  }
  static async forkSandbox(sandboxId, timeoutMs, count, opts) {
    var _this13 = this;
    var _res$data2;
    validateForkCount(count);
    const apiOpts = _this13.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.POST("/sandboxes/{sandboxID}/fork", {
      params: { path: { sandboxID: sandboxId } },
      body: {
        timeout: timeoutMs === void 0 ? void 0 : timeoutToSeconds(timeoutMs),
        count
      },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) {
      var _res$error$message, _res$error;
      throw new SandboxNotFoundError((_res$error$message = (_res$error = res.error) === null || _res$error === void 0 ? void 0 : _res$error.message) !== null && _res$error$message !== void 0 ? _res$error$message : `Sandbox ${sandboxId} not found`);
    }
    const err = handleApiError(res);
    if (err) throw err;
    return ((_res$data2 = res.data) !== null && _res$data2 !== void 0 ? _res$data2 : []).map((result) => {
      if (result.error || !result.sandbox) {
        if (!result.error) return new SandboxError("Failed to start forked sandbox");
        if (result.error.code === 404) return new NotFoundError(`${result.error.code}: ${result.error.message}`);
        return apiErrorFromCode(result.error.code, result.error.message);
      }
      return toSandboxCreateResponse(result.sandbox);
    });
  }
  static async connectSandbox(sandboxId, opts) {
    const apiOpts = this.resolveOpts(opts);
    const timeoutMs = apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.timeoutMs;
    const onResume = resolveOnResume(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.onResume);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.POST("/v2/sandboxes/{sandboxID}/connect", {
      params: { path: { sandboxID: sandboxId } },
      body: {
        timeout: timeoutMs === void 0 ? void 0 : timeoutToSeconds(timeoutMs),
        memory: onResume.action === "reboot" ? false : void 0,
        memoryMB: onResume.memoryMB,
        cpuCount: onResume.cpuCount
      },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (res.response.status === 404) throw new SandboxNotFoundError(`Paused sandbox ${sandboxId} not found`);
    const err = handleApiError(res);
    if (err) throw err;
    return toSandboxCreateResponse(res.data);
  }
};
var SandboxPaginator = class extends Paginator {
  constructor(opts) {
    super(opts, opts === null || opts === void 0 ? void 0 : opts.limit, opts === null || opts === void 0 ? void 0 : opts.nextToken);
    _defineProperty2(this, "query", void 0);
    _defineProperty2(this, "order", void 0);
    this.query = opts === null || opts === void 0 ? void 0 : opts.query;
    this.order = opts === null || opts === void 0 ? void 0 : opts.order;
  }
  async nextItems(opts) {
    var _this15 = this;
    var _this$query, _this$query2, _this$query3, _this$query4, _res$data3;
    if (!_this15.hasNext) throw new Error("No more items to fetch");
    let metadata = void 0;
    if ((_this$query = _this15.query) === null || _this$query === void 0 ? void 0 : _this$query.metadata) {
      const encodedPairs = Object.fromEntries(Object.entries(_this15.query.metadata).map(([key, value]) => [encodeURIComponent(key), encodeURIComponent(value)]));
      metadata = new URLSearchParams(encodedPairs).toString();
    }
    const apiOpts = ConnectionConfig.mergeOpts(_this15.opts, opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.GET("/v2/sandboxes", {
      params: { query: {
        metadata,
        state: (_this$query2 = _this15.query) === null || _this$query2 === void 0 ? void 0 : _this$query2.state,
        startedAfter: (_this$query3 = _this15.query) === null || _this$query3 === void 0 || (_this$query3 = _this$query3.startedAfter) === null || _this$query3 === void 0 ? void 0 : _this$query3.toISOString(),
        template: ((_this$query4 = _this15.query) === null || _this$query4 === void 0 ? void 0 : _this$query4.template) || void 0,
        order: _this15.order,
        limit: _this15.limit,
        nextToken: _this15.nextToken
      } },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    const err = handleApiError(res);
    if (err) throw err;
    _this15.updatePagination(res.response);
    return ((_res$data3 = res.data) !== null && _res$data3 !== void 0 ? _res$data3 : []).map((sandbox) => {
      var _sandbox$metadata, _sandbox$volumeMounts;
      return _objectSpread2(_objectSpread2({
        sandboxId: sandbox.sandboxID,
        templateId: sandbox.templateID
      }, sandbox.alias && { name: sandbox.alias }), {}, {
        metadata: (_sandbox$metadata = sandbox.metadata) !== null && _sandbox$metadata !== void 0 ? _sandbox$metadata : {},
        startedAt: new Date(sandbox.startedAt),
        endAt: new Date(sandbox.endAt),
        state: sandbox.state,
        cpuCount: sandbox.cpuCount,
        memoryMB: sandbox.memoryMB,
        envdVersion: sandbox.envdVersion,
        volumeMounts: (_sandbox$volumeMounts = sandbox.volumeMounts) !== null && _sandbox$volumeMounts !== void 0 ? _sandbox$volumeMounts : [],
        envdUnresponsiveAtPause: sandbox.envdUnresponsiveAtPause || void 0,
        pausedExpiresAt: sandbox.expiresAt ? new Date(sandbox.expiresAt) : void 0
      });
    });
  }
};
var SnapshotPaginator = class extends Paginator {
  constructor(opts) {
    super(opts, opts === null || opts === void 0 ? void 0 : opts.limit, opts === null || opts === void 0 ? void 0 : opts.nextToken);
    _defineProperty2(this, "sandboxId", void 0);
    _defineProperty2(this, "name", void 0);
    this.sandboxId = opts === null || opts === void 0 ? void 0 : opts.sandboxId;
    this.name = opts === null || opts === void 0 ? void 0 : opts.name;
  }
  async nextItems(opts) {
    var _this16 = this;
    var _res$data4;
    if (!_this16.hasNext) throw new Error("No more items to fetch");
    const apiOpts = ConnectionConfig.mergeOpts(_this16.opts, opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.GET("/snapshots", {
      params: { query: {
        sandboxID: _this16.sandboxId,
        name: _this16.name,
        limit: _this16.limit,
        nextToken: _this16.nextToken
      } },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    const err = handleApiError(res);
    if (err) throw err;
    _this16.updatePagination(res.response);
    return ((_res$data4 = res.data) !== null && _res$data4 !== void 0 ? _res$data4 : []).map((snapshot) => {
      var _snapshot$names;
      return {
        snapshotId: snapshot.snapshotID,
        names: (_snapshot$names = snapshot.names) !== null && _snapshot$names !== void 0 ? _snapshot$names : []
      };
    });
  }
};
var allowedOnResumeActions = ["restore", "reboot"];
var allowedOnResumeKeys = [
  "action",
  "memoryMB",
  "cpuCount"
];
function resolveOnResume(onResume) {
  var _options$action, _options$memoryMB, _options$cpuCount;
  if (onResume === void 0 || onResume === null) return {};
  const options = typeof onResume === "string" ? { action: onResume } : onResume;
  if (typeof options !== "object" || Array.isArray(options)) throw new InvalidArgumentError(`onResume must be one of: ${allowedOnResumeActions.join(", ")}, or an object (got ${JSON.stringify(onResume)}).`);
  const unknownKeys = Object.keys(options).filter((key) => !allowedOnResumeKeys.includes(key));
  if (unknownKeys.length > 0) throw new InvalidArgumentError(`onResume has unknown keys: ${unknownKeys.sort().join(", ")}.`);
  const action = (_options$action = options.action) !== null && _options$action !== void 0 ? _options$action : void 0;
  if (action !== void 0 && !allowedOnResumeActions.includes(action)) throw new InvalidArgumentError(`onResume${typeof onResume === "string" ? "" : ".action"} must be one of: ${allowedOnResumeActions.join(", ")} (got ${JSON.stringify(action)}).`);
  for (const key of ["memoryMB", "cpuCount"]) {
    var _options$key;
    const value = (_options$key = options[key]) !== null && _options$key !== void 0 ? _options$key : void 0;
    if (value !== void 0 && !(Number.isInteger(value) && value > 0)) throw new InvalidArgumentError(`onResume.${key} must be a positive integer (got ${JSON.stringify(value)}).`);
  }
  return {
    action,
    memoryMB: (_options$memoryMB = options.memoryMB) !== null && _options$memoryMB !== void 0 ? _options$memoryMB : void 0,
    cpuCount: (_options$cpuCount = options.cpuCount) !== null && _options$cpuCount !== void 0 ? _options$cpuCount : void 0
  };
}
var Sandbox = class extends SandboxApi {
  /**
  * Use {@link Sandbox.create} to create a new Sandbox instead.
  *
  * @hidden
  * @hide
  * @internal
  * @access protected
  */
  constructor(opts) {
    var _opts$sandboxDomain, _this$connectionConfi3, _this$connectionConfi4;
    super();
    _defineProperty2(this, "files", void 0);
    _defineProperty2(this, "commands", void 0);
    _defineProperty2(this, "pty", void 0);
    _defineProperty2(this, "git", void 0);
    _defineProperty2(this, "sandboxId", void 0);
    _defineProperty2(this, "sandboxDomain", void 0);
    _defineProperty2(this, "trafficAccessToken", void 0);
    _defineProperty2(this, "envdPort", 49983);
    _defineProperty2(this, "mcpPort", 50005);
    _defineProperty2(this, "connectionConfig", void 0);
    _defineProperty2(this, "envdAccessToken", void 0);
    _defineProperty2(this, "envdApiUrl", void 0);
    _defineProperty2(this, "envdDirectUrl", void 0);
    _defineProperty2(this, "envdApi", void 0);
    _defineProperty2(this, "mcpToken", void 0);
    this.connectionConfig = new ConnectionConfig(opts);
    this.sandboxId = opts.sandboxId;
    this.sandboxDomain = (_opts$sandboxDomain = opts.sandboxDomain) !== null && _opts$sandboxDomain !== void 0 ? _opts$sandboxDomain : this.connectionConfig.domain;
    this.envdAccessToken = opts.envdAccessToken;
    this.trafficAccessToken = opts.trafficAccessToken;
    this.envdApiUrl = this.connectionConfig.getSandboxUrl(this.sandboxId, {
      sandboxDomain: this.sandboxDomain,
      envdPort: this.envdPort
    });
    this.envdDirectUrl = this.connectionConfig.getSandboxDirectUrl(this.sandboxId, {
      sandboxDomain: this.sandboxDomain,
      envdPort: this.envdPort
    });
    const sandboxHeaders = {
      "E2b-Sandbox-Id": this.sandboxId,
      "E2b-Sandbox-Port": this.envdPort.toString()
    };
    const envdFetch = createEnvdFetch(this.connectionConfig);
    const envdRpcFetch = createEnvdRpcFetch(this.connectionConfig);
    const interceptors = (opts === null || opts === void 0 ? void 0 : opts.logger) ? [createRpcLogger(opts.logger)] : void 0;
    const rpcFetch = (url2, options) => {
      var _this$connectionConfi, _this$connectionConfi2, _options;
      const headers = new Headers({ "User-Agent": (_this$connectionConfi = (_this$connectionConfi2 = this.connectionConfig.headers) === null || _this$connectionConfi2 === void 0 ? void 0 : _this$connectionConfi2["User-Agent"]) !== null && _this$connectionConfi !== void 0 ? _this$connectionConfi : "" });
      new Headers(options === null || options === void 0 ? void 0 : options.headers).forEach((value, key) => headers.append(key, value));
      new Headers(sandboxHeaders).forEach((value, key) => headers.append(key, value));
      if (this.envdAccessToken) headers.append("X-Access-Token", this.envdAccessToken);
      options = _objectSpread2(_objectSpread2({}, (_options = options) !== null && _options !== void 0 ? _options : {}), {}, {
        headers,
        redirect: "follow"
      });
      return envdRpcFetch(url2, options).then(rejectProxyUnavailableResponse);
    };
    const rpcTransport = createConnectTransport({
      baseUrl: this.envdApiUrl,
      useBinaryFormat: false,
      interceptors,
      fetch: rpcFetch
    });
    const rpcStreamingTransport = createClientStreamingTransport({
      baseUrl: this.envdApiUrl,
      fetch: rpcFetch,
      interceptors
    });
    this.envdApi = new EnvdApiClient({
      apiUrl: this.envdApiUrl,
      logger: opts === null || opts === void 0 ? void 0 : opts.logger,
      envdAccessToken: this.envdAccessToken,
      headers: _objectSpread2({ "User-Agent": (_this$connectionConfi3 = (_this$connectionConfi4 = this.connectionConfig.headers) === null || _this$connectionConfi4 === void 0 ? void 0 : _this$connectionConfi4["User-Agent"]) !== null && _this$connectionConfi3 !== void 0 ? _this$connectionConfi3 : "" }, sandboxHeaders),
      fetch: (request) => envdFetch(request)
    }, { version: opts.envdVersion });
    this.files = new Filesystem(rpcTransport, this.envdApi, this.connectionConfig);
    this.commands = new Commands(rpcTransport, this.envdApi, this.connectionConfig, rpcStreamingTransport);
    this.pty = new Pty(rpcTransport, this.envdApi, this.connectionConfig, rpcStreamingTransport);
    this.git = new Git(this.commands);
  }
  /**
  * List sandboxes.
  *
  * By default (no `query.state` set in `opts`), returns sandboxes in both
  * `running` and `paused` states. To filter by state, pass
  * `opts.query.state = [...]`.
  *
  * @param opts connection options, plus optional `query` to filter by
  *   metadata / state / start time / template, `order` to sort by start
  *   time across the whole result set (not within a page), and `limit` /
  *   `nextToken` for pagination.
  *
  * @returns a {@link SandboxPaginator} that yields pages of sandboxes
  *   (running and paused by default). Iterate pages via
  *   `await paginator.nextItems()` while `paginator.hasNext` is `true`.
  */
  static list(opts) {
    return new SandboxPaginator(this.resolveOpts(opts));
  }
  static async create(templateOrOpts, opts) {
    var _this = this;
    var _templateOrOpts$templ;
    const { template, sandboxOpts } = typeof templateOrOpts === "string" ? {
      template: templateOrOpts,
      sandboxOpts: opts
    } : {
      template: (_templateOrOpts$templ = templateOrOpts === null || templateOrOpts === void 0 ? void 0 : templateOrOpts.template) !== null && _templateOrOpts$templ !== void 0 ? _templateOrOpts$templ : (templateOrOpts === null || templateOrOpts === void 0 ? void 0 : templateOrOpts.mcp) ? _this.defaultMcpTemplate : _this.defaultTemplate,
      sandboxOpts: templateOrOpts
    };
    const apiOpts = _this.resolveOpts(sandboxOpts);
    const config = new ConnectionConfig(apiOpts);
    if (config.debug) return new _this(_objectSpread2({
      sandboxId: "debug_sandbox_id",
      envdVersion: ENVD_DEBUG_FALLBACK
    }, config));
    const sandbox = new _this(_objectSpread2(_objectSpread2({}, await _this.createSandbox(template, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.timeoutMs, apiOpts)), config));
    if (sandboxOpts === null || sandboxOpts === void 0 ? void 0 : sandboxOpts.mcp) {
      sandbox.mcpToken = crypto.randomUUID();
      try {
        var _sandbox$mcpToken;
        await sandbox.commands.run(`mcp-gateway --config ${shellQuote(JSON.stringify(sandboxOpts.mcp))}`, {
          user: "root",
          envs: { GATEWAY_ACCESS_TOKEN: (_sandbox$mcpToken = sandbox.mcpToken) !== null && _sandbox$mcpToken !== void 0 ? _sandbox$mcpToken : "" }
        });
      } catch (error) {
        await sandbox.kill().catch(() => void 0);
        if (error instanceof CommandExitError) throw new SandboxError(`Failed to start MCP gateway: ${error.stderr}`);
        throw error;
      }
    }
    return sandbox;
  }
  /**
  * Connect to a sandbox. If the sandbox is paused, it will be automatically resumed.
  * Sandbox must be either running or be paused.
  *
  * With sandbox ID you can connect to the same sandbox from different places or environments (serverless functions, etc).
  *
  * @param sandboxId sandbox ID.
  * @param opts connection options.
  *
  * @returns A running sandbox instance
  *
  * @throws {@link GuestUnresponsiveError} when the paused sandbox's snapshot was taken
  * while its guest agent was not responding (`envdUnresponsiveAtPause`); connect with `onResume: 'reboot'`.
  *
  * @example
  * ```ts
  * const sandbox = await Sandbox.create()
  * const sandboxId = sandbox.sandboxId
  *
  * // Connect to the same sandbox.
  * const sameSandbox = await Sandbox.connect(sandboxId)
  * ```
  */
  static async connect(sandboxId, opts) {
    var _this2 = this;
    const apiOpts = _this2.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    if (config.debug) return new _this2(_objectSpread2({
      sandboxId,
      envdVersion: ENVD_DEBUG_FALLBACK
    }, config));
    const sandbox = await _this2.connectSandbox(sandboxId, apiOpts);
    return new _this2(_objectSpread2({
      sandboxId,
      sandboxDomain: sandbox.sandboxDomain,
      envdAccessToken: sandbox.envdAccessToken,
      trafficAccessToken: sandbox.trafficAccessToken,
      envdVersion: sandbox.envdVersion
    }, config));
  }
  /**
  * Fork a running sandbox specified by sandbox ID.
  *
  * The sandbox is checkpointed in place (briefly paused, snapshotted with its
  * full memory state, and resumed — its ID and expiration stay untouched) and
  * `count` new sandboxes are created from that snapshot. All forks boot from
  * the same snapshot, so the snapshot is captured once regardless of count.
  *
  * Each fork succeeds or fails independently — the returned array contains
  * one entry per requested fork, either a running {@link Sandbox} instance or
  * an `Error` describing why that fork failed to start
  * (`Promise.allSettled`-style). Per-fork error codes map to the same error
  * classes as other API errors (e.g. 429 to `RateLimitError`).
  *
  * @param sandboxId sandbox ID.
  * @param opts fork options — `count`, `timeoutMs` and connection options.
  *
  * @returns array with one entry per requested fork — a sandbox instance or an error.
  *
  * @example
  * ```ts
  * const sandbox = await Sandbox.create()
  *
  * const [fork1, fork2] = await Sandbox.fork(sandbox.sandboxId, { count: 2 })
  * if (fork1 instanceof Sandbox) {
  *   await fork1.commands.run('echo "hello from fork"')
  * }
  * ```
  */
  static async fork(sandboxId, opts) {
    var _this3 = this;
    const apiOpts = _this3.resolveOpts(opts);
    const config = new ConnectionConfig(apiOpts);
    return (await _this3.forkSandbox(sandboxId, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.timeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.count, apiOpts)).map((result) => result instanceof Error ? result : new _this3(_objectSpread2(_objectSpread2({}, result), config)));
  }
  /**
  * Connect to a sandbox. If the sandbox is paused, it will be automatically resumed.
  * Sandbox must be either running or be paused.
  *
  * With sandbox ID you can connect to the same sandbox from different places or environments (serverless functions, etc).
  *
  * @param opts connection options.
  *
  * @returns A running sandbox instance
  *
  * @throws {@link GuestUnresponsiveError} when the paused sandbox's snapshot was taken
  * while its guest agent was not responding (`envdUnresponsiveAtPause`); connect with `onResume: 'reboot'`.
  *
  * @example
  * ```ts
  * const sandbox = await Sandbox.create()
  * await sandbox.pause()
  *
  * // Connect to the same sandbox.
  * const sameSandbox = await sandbox.connect()
  * ```
  */
  async connect(opts) {
    var _this4 = this;
    if (_this4.connectionConfig.debug) return _this4;
    await SandboxApi.connectSandbox(_this4.sandboxId, _this4.resolveApiOpts(opts));
    return _this4;
  }
  /**
  * Fork the sandbox.
  *
  * The sandbox is checkpointed in place (briefly paused, snapshotted with its
  * full memory state, and resumed — its ID and expiration stay untouched) and
  * `count` new sandboxes are created from that snapshot. All forks boot from
  * the same snapshot, so the snapshot is captured once regardless of count.
  *
  * Each fork succeeds or fails independently — the returned array contains
  * one entry per requested fork, either a running {@link Sandbox} instance or
  * an `Error` describing why that fork failed to start
  * (`Promise.allSettled`-style). Per-fork error codes map to the same error
  * classes as other API errors (e.g. 429 to `RateLimitError`).
  *
  * @param opts fork options — `count`, `timeoutMs` and connection options.
  *
  * @returns array with one entry per requested fork — a sandbox instance or an error.
  *
  * @example
  * ```ts
  * const sandbox = await Sandbox.create()
  *
  * const [fork1, fork2] = await sandbox.fork({ count: 2 })
  * if (fork1 instanceof Sandbox) {
  *   await fork1.commands.run('echo "hello from fork"')
  * }
  * ```
  */
  async fork(opts) {
    var _this5 = this;
    return await _this5.constructor.fork(_this5.sandboxId, _this5.resolveApiOpts(opts));
  }
  /**
  * Get the host address for the specified sandbox port.
  * You can then use this address to connect to the sandbox port from outside the sandbox via HTTP or WebSocket.
  *
  * @param port number of the port in the sandbox.
  *
  * @returns host address of the sandbox port.
  *
  * @example
  * ```ts
  * const sandbox = await Sandbox.create()
  * // Start an HTTP server
  * await sandbox.commands.run('python3 -m http.server 3000', { background: true })
  * // Get the hostname of the HTTP server
  * const serverURL = sandbox.getHost(3000)
  * ```
  */
  getHost(port) {
    return this.connectionConfig.getHost(this.sandboxId, port, this.sandboxDomain);
  }
  /**
  * Check if the sandbox is running.
  *
  * @returns `true` if the sandbox is running, `false` otherwise.
  *
  * @example
  * ```ts
  * const sandbox = await Sandbox.create()
  * await sandbox.isRunning() // Returns true
  *
  * await sandbox.kill()
  * await sandbox.isRunning() // Returns false
  * ```
  */
  async isRunning(opts) {
    var _this6 = this;
    const signal = _this6.connectionConfig.getSignal(opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs, opts === null || opts === void 0 ? void 0 : opts.signal);
    const res = await _this6.envdApi.api.GET("/health", { signal });
    if (res.response.status == 502) return false;
    const err = await handleEnvdApiError(res);
    if (err) throw err;
    return true;
  }
  /**
  * Set the timeout of the sandbox.
  *
  * This method can extend or reduce the sandbox timeout set when creating the sandbox or from the last call to `.setTimeout`.
  * Maximum time a sandbox can be kept alive is 24 hours (86_400_000 milliseconds) for Pro users and 1 hour (3_600_000 milliseconds) for Hobby users.
  *
  * @param timeoutMs timeout in **milliseconds**.
  * @param opts connection options.
  */
  async setTimeout(timeoutMs, opts) {
    var _this7 = this;
    if (_this7.connectionConfig.debug) return;
    await SandboxApi.setTimeout(_this7.sandboxId, timeoutMs, _this7.resolveApiOpts(opts));
  }
  /**
  * Set how long the sandbox may stay paused and unused before it is deleted,
  * replacing the retention set on create or by an earlier call.
  *
  * For a paused sandbox the clock restarts: it is deleted `retentionMs` after
  * this call, or never when the retention is removed. A running sandbox keeps
  * the new retention for when its current run ends.
  *
  * @param retentionMs paused retention in **milliseconds**, a whole number of
  * seconds from 1 hour (`3_600_000`) to 100 years (`3_153_600_000_000`), or
  * `null` to remove it.
  * @param opts connection options.
  *
  * @example
  * ```ts
  * await sandbox.setPausedRetention(24 * 3600_000) // delete after a day paused
  * await sandbox.setPausedRetention(null) // keep it until deleted explicitly
  * ```
  */
  async setPausedRetention(retentionMs, opts) {
    var _this8 = this;
    await SandboxApi.setPausedRetention(_this8.sandboxId, retentionMs, _this8.resolveApiOpts({
      requestTimeoutMs: opts === null || opts === void 0 ? void 0 : opts.requestTimeoutMs,
      signal: opts === null || opts === void 0 ? void 0 : opts.signal
    }));
  }
  /**
  * Update the network configuration of the sandbox.
  *
  * Replaces the current egress configuration atomically — fields that are
  * omitted are cleared on the server.
  *
  * @param network new network configuration.
  * @param opts connection options.
  */
  async updateNetwork(network, opts) {
    var _this9 = this;
    await SandboxApi.updateNetwork(_this9.sandboxId, network, _this9.resolveApiOpts(opts));
  }
  /**
  * Kill the sandbox.
  *
  * @param opts connection options.
  *
  * @returns `true` if the sandbox was killed, `false` if the sandbox was not found.
  */
  async kill(opts) {
    var _this10 = this;
    if (_this10.connectionConfig.debug) return true;
    return await SandboxApi.kill(_this10.sandboxId, _this10.resolveApiOpts(opts));
  }
  /**
  * Pause a sandbox by its ID.
  *
  * @param opts connection options, plus `mode` to control the snapshot kind.
  * With `mode: 'filesystem'`, the in-memory state is dropped and only the
  * filesystem is persisted; resuming such a sandbox cold-boots (reboots) it
  * from disk, losing running processes and open connections. Defaults to
  * `'full'` (memory and filesystem). Pass `strict: true` to refuse the pause
  * when the sandbox's guest agent does not respond.
  *
  * @returns `true` if the sandbox got paused, `false` if the sandbox was already paused.
  *
  * @throws {@link ServiceBusyError} when `strict` is set and the sandbox's
  * guest agent does not respond; the sandbox keeps running.
  *
  * @example
  * ```ts
  * const sandbox = await Sandbox.create()
  * await sandbox.pause()
  *
  * // filesystem-only snapshot (resume reboots the sandbox)
  * await sandbox.pause({ mode: 'filesystem' })
  *
  * // refuse the pause if the guest agent is unresponsive
  * await sandbox.pause({ strict: true })
  * ```
  */
  async pause(opts) {
    var _this11 = this;
    return await SandboxApi.pause(_this11.sandboxId, _this11.resolveApiOpts(opts));
  }
  /**
  * @deprecated Use {@link Sandbox.pause} instead.
  */
  async betaPause(opts) {
    var _this12 = this;
    return await SandboxApi.betaPause(_this12.sandboxId, _this12.resolveApiOpts(opts));
  }
  /**
  * Create a snapshot of the sandbox's current state.
  *
  * The sandbox will be paused while the snapshot is being created.
  * The snapshot can be used to create new sandboxes with the same filesystem and state.
  * Snapshots are persistent and survive sandbox deletion.
  *
  * Use the returned `snapshotId` with `Sandbox.create(snapshotId)` to create a new sandbox from the snapshot.
  *
  * @param opts snapshot creation options including optional name, `mode`
  * (`'filesystem'` takes a filesystem-only snapshot; sandboxes created from it
  * cold-boot instead of restoring memory), and connection options.
  *
  * @returns snapshot information including the snapshot ID.
  *
  * @throws {@link SandboxError} with `statusCode` 400 when `mode: 'filesystem'`
  * is requested but the feature is not enabled for the team
  * (`snapshot_filesystem_only_disabled`), and with `statusCode` 409 when the
  * sandbox's node runs an orchestrator that predates the option
  * (`snapshot_filesystem_only_unsupported_node`). A full memory snapshot
  * still works in both cases; for 409, pause and resume the sandbox and retry.
  *
  * @example
  * ```ts
  * const sandbox = await Sandbox.create()
  * await sandbox.files.write('/app/state.json', '{"step": 1}')
  *
  * // Create a snapshot
  * const snapshot = await sandbox.createSnapshot({ name: 'my-snapshot' })
  *
  * // Create a new sandbox from the snapshot
  * const newSandbox = await Sandbox.create(snapshot.snapshotId)
  *
  * // Filesystem-only snapshot: sandboxes created from it start fresh from disk
  * const fsSnapshot = await sandbox.createSnapshot({ mode: 'filesystem' })
  * ```
  */
  async createSnapshot(opts) {
    var _this13 = this;
    return await SandboxApi.createSnapshot(_this13.sandboxId, _objectSpread2(_objectSpread2({}, _this13.resolveApiOpts(opts)), {}, {
      name: opts === null || opts === void 0 ? void 0 : opts.name,
      mode: opts === null || opts === void 0 ? void 0 : opts.mode
    }));
  }
  /**
  * List all snapshots created from this sandbox.
  *
  * @param opts list options.
  *
  * @returns paginator for listing snapshots from this sandbox.
  */
  listSnapshots(opts) {
    return SandboxApi.listSnapshots(_objectSpread2(_objectSpread2({}, this.resolveApiOpts(opts)), {}, { sandboxId: this.sandboxId }));
  }
  /**
  *
  * Get the MCP URL for the sandbox.
  *
  * @returns MCP URL for the sandbox.
  */
  getMcpUrl() {
    return `https://${this.getHost(this.mcpPort)}/mcp`;
  }
  /**
  * Get the MCP token for the sandbox.
  *
  * @returns MCP token for the sandbox, or undefined if MCP is not enabled.
  */
  async getMcpToken() {
    var _this14 = this;
    if (!_this14.mcpToken) _this14.mcpToken = await _this14.files.read("/etc/mcp-gateway/.token", { user: "root" });
    return _this14.mcpToken;
  }
  async signedFileUrl(path2, operation, opts) {
    var _this15 = this;
    var _opts;
    opts = (_opts = opts) !== null && _opts !== void 0 ? _opts : {};
    const useSignature = !!_this15.envdAccessToken;
    if (!useSignature && opts.useSignatureExpiration != void 0) throw new InvalidArgumentError("Signature expiration can be used only when sandbox is created as secured.");
    let username = opts.user;
    if (username == void 0 && compareVersions(_this15.envdApi.version, "0.4.0") < 0) username = defaultUsername;
    const fileUrl = _this15.fileUrl(path2, username);
    if (useSignature) {
      const url2 = new URL(fileUrl);
      const sig = await getSignature({
        path: path2,
        operation,
        user: username,
        expirationInSeconds: opts.useSignatureExpiration,
        envdAccessToken: _this15.envdAccessToken
      });
      url2.searchParams.set("signature", sig.signature);
      if (sig.expiration) url2.searchParams.set("signature_expiration", sig.expiration.toString());
      return url2.toString();
    }
    return fileUrl;
  }
  /**
  * Get the URL to upload a file to the sandbox.
  *
  * You have to send a POST request to this URL with the file as multipart/form-data.
  *
  * @param path path to the file in the sandbox.
  *
  * @param opts upload url options.
  *
  * @returns URL for uploading file.
  */
  async uploadUrl(path2, opts) {
    return this.signedFileUrl(path2 !== null && path2 !== void 0 ? path2 : "", "write", opts);
  }
  /**
  * Get the URL to download a file from the sandbox.
  *
  * @param path path to the file in the sandbox.
  *
  * @param opts download url options.
  *
  * @returns URL for downloading file.
  */
  async downloadUrl(path2, opts) {
    return this.signedFileUrl(path2, "read", opts);
  }
  /**
  * Get sandbox information like sandbox ID, template, metadata, started at/end at date.
  *
  * @param opts connection options.
  *
  * @returns information about the sandbox
  */
  async getInfo(opts) {
    var _this18 = this;
    return await SandboxApi.getInfo(_this18.sandboxId, _this18.resolveApiOpts(opts));
  }
  /**
  * Get the metrics of the sandbox.
  *
  * @param opts connection options.
  *
  * @returns  List of sandbox metrics containing CPU, memory and disk usage information.
  */
  async getMetrics(opts) {
    var _this19 = this;
    if (_this19.connectionConfig.debug) return [];
    if (_this19.envdApi.version) {
      if (compareVersions(_this19.envdApi.version, "0.1.5") < 0) throw new TemplateError("You need to update the template to use the new SDK.");
      if (compareVersions(_this19.envdApi.version, "0.2.4") < 0) {
        var _this$connectionConfi5, _this$connectionConfi6;
        (_this$connectionConfi5 = _this19.connectionConfig.logger) === null || _this$connectionConfi5 === void 0 || (_this$connectionConfi6 = _this$connectionConfi5.warn) === null || _this$connectionConfi6 === void 0 || _this$connectionConfi6.call(_this$connectionConfi5, "Disk metrics are not supported in this version of the sandbox, please rebuild the template to get disk metrics.");
      }
    }
    return await SandboxApi.getMetrics(_this19.sandboxId, _this19.resolveApiOpts(opts));
  }
  resolveApiOpts(opts) {
    return ConnectionConfig.mergeOpts(this.connectionConfig, opts);
  }
  fileUrl(path2, username) {
    const url2 = new URL("/files", this.envdDirectUrl);
    if (username) url2.searchParams.set("username", username);
    if (path2) url2.searchParams.set("path", path2);
    return url2.toString();
  }
};
_defineProperty2(Sandbox, "defaultTemplate", "base");
_defineProperty2(Sandbox, "defaultMcpTemplate", "mcp-gateway");
function callableTemplate(cls) {
  const bound = /* @__PURE__ */ new WeakMap();
  return new Proxy(cls, {
    apply(target, _thisArg, args) {
      return new target(...args);
    },
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "prototype" || typeof value !== "function") return value;
      const self = typeof receiver === "function" ? receiver : target;
      let methods = bound.get(self);
      if (!methods) {
        methods = /* @__PURE__ */ new Map();
        bound.set(self, methods);
      }
      let method = methods.get(prop);
      if (!method) {
        method = value.bind(self);
        methods.set(prop, method);
      }
      return method;
    }
  });
}
var TemplatePaginator = class extends Paginator {
  constructor(opts) {
    super(opts, opts === null || opts === void 0 ? void 0 : opts.limit, opts === null || opts === void 0 ? void 0 : opts.nextToken);
  }
  async nextItems(opts) {
    var _this = this;
    var _res$data;
    if (!_this.hasNext) throw new Error("No more items to fetch");
    const apiOpts = ConnectionConfig.mergeOpts(_this.opts, opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.GET("/v2/templates", {
      params: { query: {
        limit: _this.limit,
        nextToken: _this.nextToken
      } },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    const err = handleApiError(res, TemplateError);
    if (err) throw err;
    _this.updatePagination(res.response);
    return ((_res$data = res.data) !== null && _res$data !== void 0 ? _res$data : []).map(convertTemplateInfo);
  }
};
var TemplateBuildPaginator = class extends Paginator {
  constructor(nameOrId, opts) {
    var _opts$statuses, _opts$tags;
    super(opts, opts === null || opts === void 0 ? void 0 : opts.limit, opts === null || opts === void 0 ? void 0 : opts.nextToken);
    _defineProperty2(this, "nameOrId", void 0);
    _defineProperty2(this, "statuses", void 0);
    _defineProperty2(this, "tags", void 0);
    validateNameOrIdWithoutTag(nameOrId);
    this.nameOrId = nameOrId;
    for (const [name, value] of Object.entries({
      statuses: opts === null || opts === void 0 ? void 0 : opts.statuses,
      tags: opts === null || opts === void 0 ? void 0 : opts.tags
    })) if (value !== void 0 && !Array.isArray(value)) throw new InvalidArgumentError(`'${name}' must be a list.`);
    this.statuses = [...new Set((_opts$statuses = opts === null || opts === void 0 ? void 0 : opts.statuses) !== null && _opts$statuses !== void 0 ? _opts$statuses : [])];
    this.tags = [...(_opts$tags = opts === null || opts === void 0 ? void 0 : opts.tags) !== null && _opts$tags !== void 0 ? _opts$tags : []];
    for (const status of this.statuses) if (!TEMPLATE_BUILD_STATUSES.includes(status)) throw new InvalidArgumentError(`Unknown build status '${status}', expected one of: ${TEMPLATE_BUILD_STATUSES.join(", ")}.`);
    for (const tag of this.tags) if (/^[ \t\n\r\f\v]*$/.test(tag) || tag.includes(",")) throw new InvalidArgumentError(`Invalid tag '${tag}': a tag must not be empty or contain a comma.`);
  }
  async nextItems(opts) {
    var _this2 = this;
    var _res$data2;
    if (!_this2.hasNext) throw new Error("No more items to fetch");
    const apiOpts = ConnectionConfig.mergeOpts(_this2.opts, opts);
    const config = new ConnectionConfig(apiOpts);
    const res = await new ApiClient(config).api.GET("/templates/{templateID}/builds", {
      params: {
        path: { templateID: _this2.nameOrId },
        query: {
          limit: _this2.limit,
          nextToken: _this2.nextToken,
          statuses: _this2.statuses,
          tags: _this2.tags
        }
      },
      signal: config.getSignal(apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.requestTimeoutMs, apiOpts === null || apiOpts === void 0 ? void 0 : apiOpts.signal)
    });
    if (isTemplateNotFound(res.error)) throw new TemplateNotFoundError(`Template '${_this2.nameOrId}' not found`);
    const err = handleApiError(res, TemplateError);
    if (err) throw err;
    _this2.updatePagination(res.response);
    return ((_res$data2 = res.data) !== null && _res$data2 !== void 0 ? _res$data2 : []).map(convertTemplateBuildWithTags);
  }
};
var ReadyCmd = class {
  constructor(cmd) {
    _defineProperty2(this, "cmd", void 0);
    this.cmd = cmd;
  }
  getCmd() {
    return this.cmd;
  }
};
function waitForFile(filename) {
  return new ReadyCmd(`[ -f ${shellQuote(filename)} ]`);
}
function waitForTimeout(timeout) {
  return new ReadyCmd(`sleep ${Math.max(1, Math.floor(timeout / 1e3))}`);
}
var RUN_FLAGS = {
  mount: {
    type: "string",
    ignored: true
  },
  network: {
    type: "string",
    ignored: true
  },
  security: {
    type: "string",
    ignored: true
  },
  device: {
    type: "string",
    ignored: true
  }
};
var COPY_FLAGS = {
  chown: { type: "string" },
  chmod: { type: "string" },
  from: { type: "string" },
  link: {
    type: "bool",
    ignored: true
  },
  exclude: {
    type: "string",
    ignored: true
  },
  parents: {
    type: "bool",
    ignored: true
  }
};
var ADD_FLAGS = _objectSpread2(_objectSpread2({}, COPY_FLAGS), {}, {
  "keep-git-dir": {
    type: "bool",
    ignored: true
  },
  checksum: {
    type: "string",
    ignored: true
  },
  unpack: {
    type: "bool",
    ignored: true
  }
});
var FROM_FLAGS = { platform: {
  type: "string",
  ignored: true
} };
var IGNORED_INSTRUCTIONS = /* @__PURE__ */ new Set([
  "EXPOSE",
  "VOLUME",
  "LABEL",
  "MAINTAINER"
]);
function heredocTerminator(name, content) {
  let terminator = `E2B_HEREDOC_${name.replace(/[^A-Za-z0-9_]/g, "_")}`;
  while (content.includes(terminator)) terminator += "_";
  return terminator;
}
function withTrailingNewline(content) {
  return content === "" || content.endsWith("\n") ? content : content + "\n";
}
var VARIABLE_NAME = (() => {
  try {
    return new RegExp("\\p{Nd}+|[@*#?\\-$!0]|[\\p{L}\\p{Nd}_]+", "uy");
  } catch (_unused) {
    return /[0-9]+|[@*#?\-$!0]|[A-Za-z0-9_]+/y;
  }
})();
function shellLiteral(ch, stopChar) {
  return ch === "\\" || ch === "`" || ch === "$" || ch === stopChar ? "\\" + ch : ch;
}
function expandableHeredocBody(content, line) {
  let i = 0;
  function missing(stopChar) {
    throw new DockerfileSyntaxError(`syntax error: missing ${stopChar === "/" ? "'/' in ${}" : "'}'"}`, line);
  }
  function name() {
    VARIABLE_NAME.lastIndex = i;
    const match = VARIABLE_NAME.exec(content);
    if (!match) return "";
    i += match[0].length;
    return match[0];
  }
  function variable() {
    if (content[i] !== "{") {
      const varName2 = name();
      return varName2 === "" ? "\\$" : "$" + varName2;
    }
    i++;
    if (i >= content.length) missing("}");
    if (content[i] === "{" || content[i] === "}" || content[i] === ":") throw new DockerfileSyntaxError("syntax error: bad substitution", line);
    const varName = name();
    if (i >= content.length) missing("}");
    let modifier = content[i++];
    if (modifier === "}") return `\${${varName}}`;
    if (modifier === "/") {
      if (content[i] === "/") modifier += content[i++];
      const pattern = scan("/", true);
      return `\${${varName}${modifier}${pattern}/${scan("}", true)}}`;
    }
    if (modifier === ":") {
      if (i >= content.length) missing("}");
      modifier += content[i++];
    }
    const op = modifier[modifier.length - 1];
    const isPattern = op === "#" || op === "%";
    if (!"+-?#%".includes(op) || modifier.length === 2 && isPattern) throw new DockerfileSyntaxError(`unsupported modifier (${modifier}) in substitution`, line);
    return `\${${varName}${modifier}${scan("}", isPattern)}}`;
  }
  function scan(stopChar, rawEscapes = false) {
    let out = "";
    while (i < content.length) {
      const ch = content[i++];
      if (ch === stopChar) return out;
      if (ch === "\\") {
        if (i < content.length) {
          const next = content[i++];
          out += rawEscapes ? "\\" + next : shellLiteral(next, stopChar);
        }
      } else if (ch === "$") out += variable();
      else out += ch === "`" ? "\\`" : ch;
    }
    if (stopChar !== void 0) missing(stopChar);
    return out;
  }
  return scan();
}
function shellJoin(words) {
  return words.map(shellQuote).join(" ");
}
var DockerfileConverter = class {
  constructor(templateBuilder, escapeToken) {
    this.templateBuilder = templateBuilder;
    _defineProperty2(this, "lex", void 0);
    _defineProperty2(this, "envLex", void 0);
    _defineProperty2(this, "vars", /* @__PURE__ */ new Map());
    _defineProperty2(this, "userChanged", false);
    _defineProperty2(this, "workdirChanged", false);
    _defineProperty2(this, "cmd", void 0);
    _defineProperty2(this, "entrypoint", void 0);
    this.lex = new ShellLex(escapeToken);
    this.envLex = new ShellLex(escapeToken, {
      env: this.vars,
      skipUnsetEnv: false
    });
  }
  convert(instructions) {
    const fromInstructions = instructions.filter((i) => i.name === "FROM");
    if (fromInstructions.length > 1) throw new DockerfileSyntaxError("Multi-stage Dockerfiles are not supported");
    if (fromInstructions.length === 0) throw new DockerfileSyntaxError("Dockerfile must contain a FROM instruction");
    const fromInstruction = fromInstructions[0];
    const baseImage = this.handleFrom(fromInstruction);
    this.templateBuilder.setUser("root");
    this.templateBuilder.setWorkdir("/");
    for (const instruction of instructions) {
      if (instruction.name === "FROM") continue;
      if (instruction.startLine < fromInstruction.startLine && instruction.name !== "ARG") throw new DockerfileSyntaxError(`${instruction.name} must be preceded by a FROM instruction`, instruction.startLine);
      this.handleInstruction(instruction);
    }
    this.applyStartCmd();
    if (!this.userChanged) this.templateBuilder.setUser("user");
    if (!this.workdirChanged) this.templateBuilder.setWorkdir("/home/user");
    return { baseImage };
  }
  handleInstruction(instruction) {
    switch (instruction.name) {
      case "RUN":
        this.handleRun(instruction);
        break;
      case "COPY":
        this.handleCopy(instruction, COPY_FLAGS);
        break;
      case "ADD":
        this.handleCopy(instruction, ADD_FLAGS);
        break;
      case "WORKDIR":
        this.templateBuilder.setWorkdir(this.expandSingle(instruction));
        this.workdirChanged = true;
        break;
      case "USER":
        this.templateBuilder.setUser(this.expandSingle(instruction));
        this.userChanged = true;
        break;
      case "ENV":
        this.handleEnv(instruction);
        break;
      case "ARG":
        this.handleArg(instruction);
        break;
      case "CMD":
        this.parseFlags(instruction, {});
        this.cmd = {
          json: instruction.json,
          args: instruction.args
        };
        break;
      case "ENTRYPOINT":
        this.parseFlags(instruction, {});
        this.entrypoint = {
          json: instruction.json,
          args: instruction.args
        };
        break;
      default:
        if (!IGNORED_INSTRUCTIONS.has(instruction.name)) console.warn(`Unsupported instruction: ${instruction.name}`);
    }
  }
  /** Resolve quotes and escapes in a word, keeping `$VAR` references. */
  expand(instruction, word, lex = this.lex) {
    try {
      return lex.processWord(word);
    } catch (err) {
      throw new DockerfileSyntaxError(err instanceof Error ? err.message : String(err), instruction.startLine);
    }
  }
  expandSingle(instruction) {
    this.parseFlags(instruction, {});
    if (instruction.args.length !== 1) throw new DockerfileSyntaxError(`${instruction.name} requires exactly one argument`, instruction.startLine);
    return this.expand(instruction, instruction.args[0]);
  }
  parseFlags(instruction, specs) {
    const values = {};
    for (const flag of instruction.flags) {
      if (!flag.startsWith("--")) throw new DockerfileSyntaxError(`arg should start with -- : ${flag}`, instruction.startLine);
      const body = flag.slice(2);
      const eq = body.indexOf("=");
      const name = eq === -1 ? body : body.slice(0, eq);
      const rawValue = eq === -1 ? void 0 : body.slice(eq + 1);
      const spec = Object.hasOwn(specs, name) ? specs[name] : void 0;
      if (!spec) throw new DockerfileSyntaxError(`unknown flag: ${name}`, instruction.startLine);
      if (name in values) throw new DockerfileSyntaxError(`duplicate flag specified: ${name}`, instruction.startLine);
      let value;
      if (spec.type === "bool") {
        if (rawValue === void 0 || rawValue === "" || rawValue === "true") value = "true";
        else if (rawValue === "false") value = "false";
        else throw new DockerfileSyntaxError(`expecting boolean value for flag ${name}, not: ${rawValue}`, instruction.startLine);
      } else {
        if (rawValue === void 0) throw new DockerfileSyntaxError(`missing a value on flag: ${name}`, instruction.startLine);
        value = rawValue;
      }
      if (spec.ignored) {
        console.warn(`Ignoring unsupported ${instruction.name} flag --${name} (line ${instruction.startLine})`);
        continue;
      }
      values[name] = value;
    }
    return values;
  }
  handleFrom(instruction) {
    this.parseFlags(instruction, FROM_FLAGS);
    const args = instruction.args;
    if (args.length === 3 && args[1].toLowerCase() === "as") {
    } else if (args.length !== 1) throw new DockerfileSyntaxError("FROM requires either one or three arguments", instruction.startLine);
    return this.expand(instruction, args[0]);
  }
  handleRun(instruction) {
    this.parseFlags(instruction, RUN_FLAGS);
    const { args, json: json2, heredocs } = instruction;
    if (args.length === 0) throw new DockerfileSyntaxError("RUN requires at least one argument", instruction.startLine);
    let command;
    if (json2) command = shellJoin(args);
    else if (heredocs.length > 0) command = this.runWithHeredocs(args[0], heredocs);
    else command = args[0];
    this.templateBuilder.runCmd(command);
  }
  runWithHeredocs(line, heredocs) {
    const heredocContent = (heredoc) => heredoc.chomp ? chompHeredocContent(heredoc.content) : heredoc.content;
    if (heredocs.length === 1 && parseHeredoc(line.trim())) {
      const heredoc = heredocs[0];
      const content = heredocContent(heredoc);
      if (!content.startsWith("#!")) return content;
      const script = shellQuote(`/tmp/${heredoc.name}`);
      const terminator = heredocTerminator(heredoc.name, content);
      return `cat <<'${terminator}' >${script}
` + withTrailingNewline(content) + `${terminator}
chmod +x ${script} && ${script}
E2B_EXIT=$?; rm -f ${script}; exit $E2B_EXIT`;
    }
    let full = line;
    for (const heredoc of heredocs) full += "\n" + heredoc.content + heredoc.name;
    return full;
  }
  handleCopy(instruction, specs) {
    const flags = this.parseFlags(instruction, specs);
    if (instruction.args.length < 2) throw new DockerfileSyntaxError(`${instruction.name} requires at least two arguments`, instruction.startLine);
    if (flags.from !== void 0) throw new DockerfileSyntaxError(`${instruction.name} --from is not supported (multi-stage builds are not supported)`, instruction.startLine);
    const user = flags.chown !== void 0 ? this.expand(instruction, flags.chown) : void 0;
    let mode;
    if (flags.chmod !== void 0) {
      const chmod = this.expand(instruction, flags.chmod);
      const resolved = this.expand(instruction, flags.chmod, this.envLex);
      if (!/^[0-7]{3,4}$/.test(resolved)) {
        const detail = resolved === chmod ? "" : ` (resolves to "${resolved}")`;
        throw new DockerfileSyntaxError(`invalid chmod value "${chmod}"${detail}, expected an octal mode such as 0755`, instruction.startLine);
      }
      mode = parseInt(resolved, 8);
    }
    const rawDest = instruction.args[instruction.args.length - 1];
    if (parseHeredoc(rawDest)) throw new DockerfileSyntaxError(`${instruction.name} cannot accept a heredoc as a destination`, instruction.startLine);
    const dest = this.expand(instruction, rawDest);
    const heredocsByName = new Map(instruction.heredocs.map((heredoc) => [heredoc.name, heredoc]));
    for (const rawSrc of instruction.args.slice(0, -1)) {
      const heredoc = parseHeredoc(rawSrc);
      if (heredoc) {
        const content = heredocsByName.get(heredoc.name);
        if (!content) throw new DockerfileSyntaxError(`missing heredoc content for ${heredoc.name}`, instruction.startLine);
        this.copyHeredoc(content, dest, user, mode, instruction.startLine);
        continue;
      }
      const src = this.expand(instruction, rawSrc);
      if (instruction.name === "ADD" && /^[a-z][a-z0-9+.-]*:\/\//i.test(src)) throw new DockerfileSyntaxError(`ADD from a remote URL is not supported: ${src}`, instruction.startLine);
      this.templateBuilder.copy(src, dest, {
        user,
        mode
      });
    }
  }
  /** `COPY <<EOF /path` writes the heredoc body to a file inside the sandbox. */
  copyHeredoc(heredoc, dest, user, mode, line) {
    let content = heredoc.chomp ? chompHeredocContent(heredoc.content) : heredoc.content;
    if (heredoc.expand) content = expandableHeredocBody(content, line);
    const plainTerminator = heredocTerminator(heredoc.name, content);
    const terminator = heredoc.expand ? plainTerminator : `'${plainTerminator}'`;
    const target = '"$E2B_HEREDOC_DEST"';
    let command = dest.endsWith("/") ? `E2B_HEREDOC_DEST=${shellQuote(dest + heredoc.name)}
` : `E2B_HEREDOC_DEST=${shellQuote(dest)}
if [ -d ${target} ]; then E2B_HEREDOC_DEST=${target}/${shellQuote(heredoc.name)}; fi
`;
    command += `mkdir -p "$(dirname ${target})" && cat <<${terminator} >${target}
` + withTrailingNewline(content) + plainTerminator;
    if (user !== void 0) command += `
chown ${shellQuote(user)} ${target}`;
    if (mode !== void 0) command += `
chmod ${mode.toString(8)} ${target}`;
    this.templateBuilder.runCmd(command, { user: "root" });
  }
  handleEnv(instruction) {
    this.parseFlags(instruction, {});
    const { args } = instruction;
    if (args.length === 0) throw new DockerfileSyntaxError("ENV requires at least one argument", instruction.startLine);
    const envs = {};
    for (let i = 0; i + 2 < args.length; i += 3) {
      const key = this.expand(instruction, args[i]);
      if (key === "") throw new DockerfileSyntaxError("ENV names can not be blank", instruction.startLine);
      envs[key] = this.expand(instruction, args[i + 1]);
      this.vars.set(key, this.expand(instruction, args[i + 1], this.envLex));
    }
    this.templateBuilder.setEnvs(envs);
  }
  handleArg(instruction) {
    this.parseFlags(instruction, {});
    const { args } = instruction;
    if (args.length === 0) throw new DockerfileSyntaxError("ARG requires at least one argument", instruction.startLine);
    const envs = {};
    for (const arg of args) {
      const eq = arg.indexOf("=");
      const key = this.expand(instruction, eq === -1 ? arg : arg.slice(0, eq));
      if (key === "") throw new DockerfileSyntaxError("ARG names can not be blank", instruction.startLine);
      const value = arg.slice(eq + 1);
      envs[key] = eq === -1 ? "" : this.expand(instruction, value);
      this.vars.set(key, eq === -1 ? "" : this.expand(instruction, value, this.envLex));
    }
    this.templateBuilder.setEnvs(envs);
  }
  /**
  * Combine ENTRYPOINT and CMD following Docker's rules:
  * - exec-form ENTRYPOINT gets CMD appended as arguments
  *   (a shell-form CMD is appended as `/bin/sh -c <cmd>`),
  * - shell-form ENTRYPOINT ignores CMD,
  * - without ENTRYPOINT the CMD is used as-is.
  */
  applyStartCmd() {
    const { cmd, entrypoint } = this;
    let command;
    if (entrypoint) {
      if (entrypoint.json) {
        const words = [...entrypoint.args];
        if (cmd) {
          if (cmd.json) words.push(...cmd.args);
          else if (cmd.args.length > 0) words.push("/bin/sh", "-c", cmd.args[0]);
        }
        command = words.length > 0 ? shellJoin(words) : void 0;
      } else command = entrypoint.args.length > 0 ? entrypoint.args[0] : void 0;
    } else if (cmd) {
      if (cmd.json) command = cmd.args.length > 0 ? shellJoin(cmd.args) : void 0;
      else command = cmd.args.length > 0 ? cmd.args[0] : void 0;
    }
    if (command !== void 0 && command.trim() !== "") this.templateBuilder.setStartCmd(command, waitForTimeout(2e4));
  }
};
function readDockerfile(dockerfileContentOrPath) {
  try {
    if (fs.existsSync(dockerfileContentOrPath) && fs.statSync(dockerfileContentOrPath).isFile()) return fs.readFileSync(dockerfileContentOrPath, "utf-8");
  } catch (_unused2) {
  }
  return dockerfileContentOrPath;
}
function parseDockerfile(dockerfileContentOrPath, templateBuilder) {
  const dockerfileContent = readDockerfile(dockerfileContentOrPath);
  const ast = parseDockerfileAst(dockerfileContent);
  for (const warning of ast.warnings) console.warn(`${warning.message} (line ${warning.line})`);
  return new DockerfileConverter(templateBuilder, ast.escapeToken).convert(ast.instructions);
}
var TemplateBase = class extends ClientFactory {
  constructor(options) {
    var _options$fileContextP, _getCallerDirectory, _options$fileIgnorePa;
    super();
    _defineProperty2(this, "defaultBaseImage", "e2bdev/base");
    _defineProperty2(this, "baseImage", this.defaultBaseImage);
    _defineProperty2(this, "baseTemplate", void 0);
    _defineProperty2(this, "registryConfig", void 0);
    _defineProperty2(this, "startCmd", void 0);
    _defineProperty2(this, "readyCmd", void 0);
    _defineProperty2(this, "force", false);
    _defineProperty2(this, "forceNextLayer", false);
    _defineProperty2(this, "instructions", []);
    _defineProperty2(this, "fileContextPath", void 0);
    _defineProperty2(this, "fileIgnorePatterns", []);
    _defineProperty2(this, "logsRefreshFrequency", 200);
    _defineProperty2(this, "stackTraces", []);
    this.fileContextPath = (_options$fileContextP = options === null || options === void 0 ? void 0 : options.fileContextPath) !== null && _options$fileContextP !== void 0 ? _options$fileContextP : runtime === "browser" ? "." : (_getCallerDirectory = getCallerDirectory()) !== null && _getCallerDirectory !== void 0 ? _getCallerDirectory : ".";
    this.fileIgnorePatterns = (_options$fileIgnorePa = options === null || options === void 0 ? void 0 : options.fileIgnorePatterns) !== null && _options$fileIgnorePa !== void 0 ? _options$fileIgnorePa : this.fileIgnorePatterns;
  }
  /**
  * Convert a template to JSON representation.
  *
  * @param template The template to convert
  * @param computeHashes Whether to compute file hashes for cache invalidation
  * @returns JSON string representation of the template
  */
  static toJSON(template, computeHashes = true) {
    return template.toJSON(computeHashes);
  }
  /**
  * Convert a template to Dockerfile format.
  * Note: Templates based on other E2B templates cannot be converted to Dockerfile.
  *
  * @param template The template to convert
  * @returns Dockerfile string representation
  * @throws Error if the template is based on another E2B template
  */
  static toDockerfile(template) {
    return template.toDockerfile();
  }
  static async build(template, nameOrOptions, options) {
    var _this = this;
    var _this$resolveOpts;
    const { name, buildOptions } = normalizeBuildArguments(nameOrOptions, options);
    const buildOpts = (_this$resolveOpts = _this.resolveOpts(buildOptions)) !== null && _this$resolveOpts !== void 0 ? _this$resolveOpts : {};
    try {
      var _buildOpts$onBuildLog, _buildOpts$onBuildLog2;
      (_buildOpts$onBuildLog = buildOpts.onBuildLogs) === null || _buildOpts$onBuildLog === void 0 || _buildOpts$onBuildLog.call(buildOpts, new LogEntryStart(/* @__PURE__ */ new Date(), "Build started"));
      const baseTemplate = template;
      const config = new ConnectionConfig(buildOpts);
      const client = new ApiClient(config);
      const data = await baseTemplate.build(client, config, name, buildOpts);
      (_buildOpts$onBuildLog2 = buildOpts.onBuildLogs) === null || _buildOpts$onBuildLog2 === void 0 || _buildOpts$onBuildLog2.call(buildOpts, new LogEntry(/* @__PURE__ */ new Date(), "info", "Waiting for logs..."));
      await waitForBuildFinish(client, {
        templateID: data.templateId,
        buildID: data.buildId,
        onBuildLogs: buildOpts.onBuildLogs,
        logsRefreshFrequency: baseTemplate.logsRefreshFrequency,
        stackTraces: baseTemplate.stackTraces,
        signal: buildOpts.signal,
        requestTimeoutMs: config.requestTimeoutMs
      });
      return data;
    } finally {
      var _buildOpts$onBuildLog3;
      (_buildOpts$onBuildLog3 = buildOpts.onBuildLogs) === null || _buildOpts$onBuildLog3 === void 0 || _buildOpts$onBuildLog3.call(buildOpts, new LogEntryEnd(/* @__PURE__ */ new Date(), "Build finished"));
    }
  }
  static async buildInBackground(template, nameOrOptions, options) {
    var _this2 = this;
    var _this$resolveOpts2;
    const { name, buildOptions } = normalizeBuildArguments(nameOrOptions, options);
    const buildOpts = (_this$resolveOpts2 = _this2.resolveOpts(buildOptions)) !== null && _this$resolveOpts2 !== void 0 ? _this$resolveOpts2 : {};
    const config = new ConnectionConfig(buildOpts);
    const client = new ApiClient(config);
    return template.build(client, config, name, buildOpts);
  }
  /**
  * Get the status of a build.
  *
  * @param data Build identifiers
  * @param options Authentication options
  *
  * @example
  * ```ts
  * const status = await Template.getBuildStatus(data)
  * ```
  */
  static async getBuildStatus(data, options) {
    const config = new ConnectionConfig(this.resolveOpts(options));
    return await getBuildStatus(new ApiClient(config), {
      templateID: data.templateId,
      buildID: data.buildId,
      logsOffset: options === null || options === void 0 ? void 0 : options.logsOffset
    }, config.getSignal(void 0, options === null || options === void 0 ? void 0 : options.signal));
  }
  /**
  * Check if a template with the given name exists.
  *
  * @param name Template name to check
  * @param options Authentication options
  * @returns True if the name exists, false otherwise
  *
  * @example
  * ```ts
  * const exists = await Template.exists('my-python-env')
  * if (exists) {
  *   console.log('Template exists!')
  * }
  * ```
  */
  static async exists(name, options) {
    return this.aliasExists(name, options);
  }
  /**
  * Check if a template with the given alias exists.
  *
  * @param alias Template alias to check
  * @param options Authentication options
  * @returns True if the alias exists, false otherwise
  *
  * @deprecated Use `exists` instead.
  * @example
  * ```ts
  * const exists = await Template.aliasExists('my-python-env')
  * if (exists) {
  *   console.log('Template exists!')
  * }
  * ```
  */
  static async aliasExists(alias, options) {
    const config = new ConnectionConfig(this.resolveOpts(options));
    return checkAliasExists(new ApiClient(config), { alias }, config.getSignal(void 0, options === null || options === void 0 ? void 0 : options.signal));
  }
  /**
  * Assign tag(s) to an existing template build.
  *
  * @param targetName Template name in 'name:tag' format (the source build to tag from)
  * @param tags Tag or tags to assign
  * @param options Authentication options
  * @returns Tag info with buildId and assigned tags
  *
  * @example
  * ```ts
  * // Assign a single tag
  * await Template.assignTags('my-template:v1.0', 'production')
  *
  * // Assign multiple tags
  * await Template.assignTags('my-template:v1.0', ['production', 'stable'])
  * ```
  */
  static async assignTags(targetName, tags, options) {
    const config = new ConnectionConfig(this.resolveOpts(options));
    return assignTags(new ApiClient(config), {
      targetName,
      tags: Array.isArray(tags) ? tags : [tags]
    }, config.getSignal(void 0, options === null || options === void 0 ? void 0 : options.signal));
  }
  /**
  * Remove tag(s) from a template.
  *
  * @param name Template name
  * @param tags Tag or tags to remove
  * @param options Authentication options
  *
  * @example
  * ```ts
  * // Remove a single tag
  * await Template.removeTags('my-template', 'production')
  *
  * // Remove multiple tags from a template
  * await Template.removeTags('my-template', ['production', 'staging'])
  * ```
  */
  static async removeTags(name, tags, options) {
    const config = new ConnectionConfig(this.resolveOpts(options));
    return removeTags(new ApiClient(config), {
      name,
      tags: Array.isArray(tags) ? tags : [tags]
    }, config.getSignal(void 0, options === null || options === void 0 ? void 0 : options.signal));
  }
  /**
  * Get all tags for a template.
  *
  * @param templateId Template ID or name
  * @param options Authentication options
  * @returns Array of tag details including tag name, buildId, and creation date
  *
  * @example
  * ```ts
  * const tags = await Template.getTags('my-template')
  * for (const tag of tags) {
  *   console.log(`Tag: ${tag.tag}, Build: ${tag.buildId}, Created: ${tag.createdAt}`)
  * }
  * ```
  */
  static async getTags(templateId, options) {
    const config = new ConnectionConfig(this.resolveOpts(options));
    return getTemplateTags(new ApiClient(config), { templateID: templateId }, config.getSignal(void 0, options === null || options === void 0 ? void 0 : options.signal));
  }
  /**
  * Get a template with its default build.
  *
  * `defaultBuild` is the build sandboxes start from, and is not set until one
  * is ready. `buildStatus` follows the latest build tagged `default`, so it
  * can show a rebuild that is still running. For the build another tag points
  * at, use `Template.listBuilds(nameOrId, { tags: [tag] })`.
  *
  * @param nameOrId Name or ID of one of your team's templates, without a tag
  * @param options Authentication options
  * @returns The template ID, names, visibility, `buildStatus` of the latest
  * `default`-tagged build, build and spawn counts, timestamps, and
  * `defaultBuild` (its build ID, status, `cpuCount`, `maxCpuCount`,
  * `memoryMB`, `maxMemoryMB` and disk size); `defaultBuild` is `undefined`
  * until a build is ready
  * @throws InvalidArgumentError if `nameOrId` is not a name or ID, or
  * includes a tag
  * @throws TemplateNotFoundError if the template is not found
  *
  * @example
  * ```ts
  * const info = await Template.getInfo('my-template')
  * console.log(info.defaultBuild?.cpuCount, info.defaultBuild?.maxCpuCount)
  * ```
  */
  static async getInfo(nameOrId, options) {
    var _this9 = this;
    validateNameOrIdWithoutTag(nameOrId);
    const config = new ConnectionConfig(_this9.resolveOpts(options));
    return getTemplateInfo(new ApiClient(config), { templateID: nameOrId }, config.getSignal(void 0, options === null || options === void 0 ? void 0 : options.signal));
  }
  /**
  * List the builds of a template, newest first.
  *
  * @param nameOrId Name or ID of one of your team's templates, without a tag
  * @param opts connection, filter and pagination options.
  *
  * @returns a {@link TemplateBuildPaginator} that yields pages of builds,
  * each with the tags that point at it. Drain it with
  * `while (paginator.hasNext) await paginator.nextItems()`. Fetching a page
  * throws `TemplateNotFoundError` if the template is not found.
  * @throws InvalidArgumentError if `nameOrId` is not a name or ID or includes
  * a tag, a filter is not a list, a status is unknown, or a tag is empty or
  * contains a comma
  *
  * @example
  * ```ts
  * // The build the `v2` tag points at, with its CPU counts
  * const [build] = await Template.listBuilds('my-template', {
  *   tags: ['v2'],
  * }).nextItems()
  * console.log(build?.cpuCount, build?.maxCpuCount)
  * ```
  */
  static listBuilds(nameOrId, opts) {
    return new TemplateBuildPaginator(nameOrId, this.resolveOpts(opts));
  }
  /**
  * List the project's templates.
  *
  * @param opts connection and pagination options.
  *
  * @returns a {@link TemplatePaginator} that yields pages of templates.
  *
  * @example
  * ```ts
  * const paginator = Template.list({ limit: 50 })
  * while (paginator.hasNext) {
  *   const templates = await paginator.nextItems()
  *   console.log(templates)
  * }
  * ```
  */
  static list(opts) {
    return new TemplatePaginator(this.resolveOpts(opts));
  }
  /**
  * Delete a template or snapshot.
  *
  * @param nameOrId Template or snapshot name or ID
  * @param options Authentication options
  * @returns `true` if the template was deleted, `false` if it was not found
  * @throws TemplateError if the API returns an error other than not found
  *
  * @example
  * ```ts
  * const deleted = await Template.delete('my-template')
  * ```
  */
  static async delete(nameOrId, options) {
    const config = new ConnectionConfig(this.resolveOpts(options));
    return deleteTemplate(new ApiClient(config), { templateID: nameOrId }, config.getSignal(void 0, options === null || options === void 0 ? void 0 : options.signal));
  }
  fromDebianImage(variant = "stable") {
    return this.fromImage(`debian:${variant}`);
  }
  fromUbuntuImage(variant = "latest") {
    return this.fromImage(`ubuntu:${variant}`);
  }
  fromFedoraImage(variant = "44") {
    return this.fromImage(`fedora:${variant}`);
  }
  fromAlpineImage(variant = "3.24") {
    return this.fromImage(`alpine:${variant}`);
  }
  fromArchImage(variant = "latest") {
    return this.fromImage(`archlinux:${variant}`);
  }
  fromPythonImage(version2 = "3") {
    return this.fromImage(`python:${version2}`);
  }
  fromNodeImage(variant = "lts") {
    return this.fromImage(`node:${variant}`);
  }
  fromBunImage(variant = "latest") {
    return this.fromImage(`oven/bun:${variant}`);
  }
  fromBaseImage() {
    return this.fromImage(this.defaultBaseImage);
  }
  fromImage(baseImage, credentials) {
    if (credentials && (!credentials.username || !credentials.password)) throw new InvalidArgumentError("Both username and password are required when providing registry credentials", getCallerFrame());
    this.baseImage = baseImage;
    this.baseTemplate = void 0;
    if (credentials) this.registryConfig = {
      type: "registry",
      username: credentials.username,
      password: credentials.password
    };
    if (this.forceNextLayer) this.force = true;
    this.collectStackTrace();
    return this;
  }
  fromTemplate(template) {
    this.baseTemplate = template;
    this.baseImage = void 0;
    if (this.forceNextLayer) this.force = true;
    this.collectStackTrace();
    return this;
  }
  fromDockerfile(dockerfileContentOrPath) {
    const { baseImage } = parseDockerfile(dockerfileContentOrPath, this);
    this.baseImage = baseImage;
    this.baseTemplate = void 0;
    if (this.forceNextLayer) this.force = true;
    this.collectStackTrace();
    return this;
  }
  fromAWSRegistry(image, credentials) {
    this.baseImage = image;
    this.baseTemplate = void 0;
    this.registryConfig = {
      type: "aws",
      awsAccessKeyId: credentials.accessKeyId,
      awsSecretAccessKey: credentials.secretAccessKey,
      awsRegion: credentials.region
    };
    if (this.forceNextLayer) this.force = true;
    this.collectStackTrace();
    return this;
  }
  fromGCPRegistry(image, credentials) {
    this.baseImage = image;
    this.baseTemplate = void 0;
    this.registryConfig = {
      type: "gcp",
      serviceAccountJson: readGCPServiceAccountJSON(this.fileContextPath.toString(), credentials.serviceAccountJSON)
    };
    if (this.forceNextLayer) this.force = true;
    this.collectStackTrace();
    return this;
  }
  copy(src, dest, options) {
    if (runtime === "browser") throw new Error("Browser runtime is not supported for copy");
    const srcs = Array.isArray(src) ? src : [src];
    const stackTrace = getCallerFrame();
    for (const src2 of srcs) {
      var _options$user;
      const srcString = src2.toString();
      validateRelativePath(srcString, stackTrace);
      const args = [
        srcString,
        dest.toString(),
        (_options$user = options === null || options === void 0 ? void 0 : options.user) !== null && _options$user !== void 0 ? _options$user : "",
        (options === null || options === void 0 ? void 0 : options.mode) !== void 0 ? padOctal(options.mode) : ""
      ];
      this.instructions.push({
        type: "COPY",
        args,
        force: (options === null || options === void 0 ? void 0 : options.forceUpload) || this.forceNextLayer,
        forceUpload: options === null || options === void 0 ? void 0 : options.forceUpload,
        resolveSymlinks: options === null || options === void 0 ? void 0 : options.resolveSymlinks,
        gzip: options === null || options === void 0 ? void 0 : options.gzip
      });
      this.collectStackTrace();
    }
    return this;
  }
  copyItems(items) {
    if (runtime === "browser") throw new Error("Browser runtime is not supported for copyItems");
    const stackTrace = getCallerFrame();
    for (const item of items) try {
      this.copy(item.src, item.dest, {
        forceUpload: item.forceUpload,
        user: item.user,
        mode: item.mode,
        resolveSymlinks: item.resolveSymlinks,
        gzip: item.gzip
      });
    } catch (error) {
      const copyError = error;
      copyError.stack = stackTrace;
      throw copyError;
    }
    return this;
  }
  remove(path2, options) {
    const paths = Array.isArray(path2) ? path2 : [path2];
    const args = ["rm"];
    if (options === null || options === void 0 ? void 0 : options.recursive) args.push("-r");
    if (options === null || options === void 0 ? void 0 : options.force) args.push("-f");
    args.push(...paths.map((p) => shellQuote(p.toString())));
    return this.runCmd(args.join(" "), { user: options === null || options === void 0 ? void 0 : options.user });
  }
  rename(src, dest, options) {
    const args = [
      "mv",
      shellQuote(src.toString()),
      shellQuote(dest.toString())
    ];
    if (options === null || options === void 0 ? void 0 : options.force) args.push("-f");
    return this.runCmd(args.join(" "), { user: options === null || options === void 0 ? void 0 : options.user });
  }
  makeDir(path2, options) {
    const paths = Array.isArray(path2) ? path2 : [path2];
    const args = ["mkdir", "-p"];
    if ((options === null || options === void 0 ? void 0 : options.mode) !== void 0) args.push(`-m ${padOctal(options.mode)}`);
    args.push(...paths.map((p) => shellQuote(p.toString())));
    return this.runCmd(args.join(" "), { user: options === null || options === void 0 ? void 0 : options.user });
  }
  makeSymlink(src, dest, options) {
    const args = ["ln", "-s"];
    if (options === null || options === void 0 ? void 0 : options.force) args.push("-f");
    args.push(shellQuote(src.toString()), shellQuote(dest.toString()));
    return this.runCmd(args.join(" "), { user: options === null || options === void 0 ? void 0 : options.user });
  }
  runCmd(commandOrCommands, options) {
    const args = [(Array.isArray(commandOrCommands) ? commandOrCommands : [commandOrCommands]).join(" && ")];
    if (options === null || options === void 0 ? void 0 : options.user) args.push(options.user);
    this.instructions.push({
      type: "RUN",
      args,
      force: this.forceNextLayer
    });
    this.collectStackTrace();
    return this;
  }
  setWorkdir(workdir) {
    this.instructions.push({
      type: "WORKDIR",
      args: [workdir.toString()],
      force: this.forceNextLayer
    });
    this.collectStackTrace();
    return this;
  }
  setUser(user) {
    this.instructions.push({
      type: "USER",
      args: [user],
      force: this.forceNextLayer
    });
    this.collectStackTrace();
    return this;
  }
  pipInstall(packages, options) {
    var _options$g;
    const g = (_options$g = options === null || options === void 0 ? void 0 : options.g) !== null && _options$g !== void 0 ? _options$g : true;
    const args = ["pip", "install"];
    const packageList = packages ? Array.isArray(packages) ? packages : [packages] : void 0;
    if (g === false) args.push("--user");
    if (packageList) args.push(...packageList);
    else args.push(".");
    return this.runCmd(args.join(" "), { user: g ? "root" : void 0 });
  }
  npmInstall(packages, options) {
    const args = ["npm", "install"];
    const packageList = packages ? Array.isArray(packages) ? packages : [packages] : void 0;
    if (options === null || options === void 0 ? void 0 : options.g) args.push("-g");
    if (options === null || options === void 0 ? void 0 : options.dev) args.push("--save-dev");
    if (packageList) args.push(...packageList);
    return this.runCmd(args.join(" "), { user: (options === null || options === void 0 ? void 0 : options.g) ? "root" : void 0 });
  }
  bunInstall(packages, options) {
    const args = ["bun", "install"];
    const packageList = packages ? Array.isArray(packages) ? packages : [packages] : void 0;
    if (options === null || options === void 0 ? void 0 : options.g) args.push("-g");
    if (options === null || options === void 0 ? void 0 : options.dev) args.push("--dev");
    if (packageList) args.push(...packageList);
    return this.runCmd(args.join(" "), { user: (options === null || options === void 0 ? void 0 : options.g) ? "root" : void 0 });
  }
  aptInstall(packages, options) {
    const packageList = Array.isArray(packages) ? packages : [packages];
    return this.runCmd(["apt-get update", `DEBIAN_FRONTEND=noninteractive DEBCONF_NOWARNINGS=yes apt-get install -y ${(options === null || options === void 0 ? void 0 : options.noInstallRecommends) ? "--no-install-recommends " : ""}${(options === null || options === void 0 ? void 0 : options.fixMissing) ? "--fix-missing " : ""}${packageList.join(" ")}`], { user: "root" });
  }
  addMcpServer(servers) {
    if (this.baseTemplate !== "mcp-gateway") throw new BuildError("MCP servers can only be added to mcp-gateway template", getCallerFrame());
    const serverList = Array.isArray(servers) ? servers : [servers];
    return this.runCmd(`mcp-gateway pull ${serverList.join(" ")}`, { user: "root" });
  }
  gitClone(url2, path2, options) {
    const args = [
      "git",
      "clone",
      shellQuote(url2)
    ];
    if (options === null || options === void 0 ? void 0 : options.branch) {
      args.push(`--branch ${shellQuote(options.branch)}`);
      args.push("--single-branch");
    }
    if (options === null || options === void 0 ? void 0 : options.depth) args.push(`--depth ${options.depth}`);
    if (path2) args.push(shellQuote(path2.toString()));
    return this.runCmd(args.join(" "), { user: options === null || options === void 0 ? void 0 : options.user });
  }
  setStartCmd(startCommand, readyCommand) {
    this.startCmd = startCommand;
    if (readyCommand instanceof ReadyCmd) this.readyCmd = readyCommand.getCmd();
    else this.readyCmd = readyCommand;
    this.collectStackTrace();
    return this;
  }
  setReadyCmd(readyCommand) {
    if (readyCommand instanceof ReadyCmd) this.readyCmd = readyCommand.getCmd();
    else this.readyCmd = readyCommand;
    this.collectStackTrace();
    return this;
  }
  setEnvs(envs) {
    if (Object.keys(envs).length === 0) return this;
    this.instructions.push({
      type: "ENV",
      args: Object.entries(envs).flatMap(([key, value]) => [key, value]),
      force: this.forceNextLayer
    });
    this.collectStackTrace();
    return this;
  }
  skipCache() {
    this.forceNextLayer = true;
    return this;
  }
  betaDevContainerPrebuild(devcontainerDirectory) {
    if (this.baseTemplate !== "devcontainer") throw new BuildError("Devcontainers can only used in the devcontainer template", getCallerFrame());
    return this.runCmd(`devcontainer build --workspace-folder ${shellQuote(devcontainerDirectory)}`, { user: "root" });
  }
  betaSetDevContainerStart(devcontainerDirectory) {
    if (this.baseTemplate !== "devcontainer") throw new BuildError("Devcontainers can only used in the devcontainer template", getCallerFrame());
    const dir = shellQuote(devcontainerDirectory);
    return this.setStartCmd(`sudo devcontainer up --workspace-folder ${dir} && sudo /prepare-exec.sh ${dir} | sudo tee /devcontainer.sh > /dev/null && sudo chmod +x /devcontainer.sh && sudo touch /devcontainer.up`, waitForFile("/devcontainer.up"));
  }
  /**
  * Collect the current stack trace for debugging purposes.
  *
  * The trace resolves to the first frame outside the SDK, so methods that
  * delegate to other builder methods (e.g. `remove()` → `runCmd()`) collect
  * the user's call site without any bookkeeping.
  *
  * @returns this for method chaining
  */
  collectStackTrace() {
    this.stackTraces.push(getCallerFrame());
    return this;
  }
  /**
  * Convert the template to JSON representation.
  *
  * @param computeHashes Whether to compute file hashes for COPY instructions
  * @returns JSON string representation of the template
  */
  async toJSON(computeHashes) {
    var _this11 = this;
    let instructions = _this11.instructions;
    if (computeHashes) instructions = await _this11.instructionsWithHashes();
    return JSON.stringify(_this11.serialize(instructions), void 0, 2);
  }
  /**
  * Convert the template to Dockerfile format.
  *
  * Note: Only templates based on Docker images can be converted to Dockerfile.
  * Templates based on other E2B templates cannot be converted because they
  * may use features not available in standard Dockerfiles.
  *
  * @returns Dockerfile string representation
  * @throws Error if template is based on another E2B template or has no base image
  */
  toDockerfile() {
    if (this.baseTemplate !== void 0) throw new Error("Cannot convert template built from another template to Dockerfile. Templates based on other templates can only be built using the E2B API.");
    if (this.baseImage === void 0) throw new Error("No base image specified for template");
    let dockerfile = `FROM ${this.baseImage}
`;
    for (const instruction of this.instructions) {
      if (instruction.type === "RUN") {
        dockerfile += `RUN ${instruction.args[0]}
`;
        continue;
      }
      if (instruction.type === "COPY") {
        dockerfile += `COPY ${instruction.args[0]} ${instruction.args[1]}
`;
        continue;
      }
      if (instruction.type === "ENV") {
        const values = [];
        for (let i = 0; i < instruction.args.length; i += 2) values.push(`${instruction.args[i]}=${instruction.args[i + 1]}`);
        dockerfile += `ENV ${values.join(" ")}
`;
        continue;
      }
      dockerfile += `${instruction.type} ${instruction.args.join(" ")}
`;
    }
    if (this.startCmd) dockerfile += `ENTRYPOINT ${this.startCmd}
`;
    return dockerfile;
  }
  /**
  * Internal implementation of the template build process.
  *
  * @param client API client for communicating with E2B backend
  * @param name Template name in 'name' or 'name:tag' format
  * @param tags Additional tags to assign to the build
  * @param options Build configuration options
  * @throws BuildError if the build fails
  */
  async build(client, config, name, options) {
    var _this12 = this;
    var _options$onBuildLogs, _options$onBuildLogs2, _options$onBuildLogs5, _options$onBuildLogs6;
    if (options.skipCache) _this12.force = true;
    (_options$onBuildLogs = options.onBuildLogs) === null || _options$onBuildLogs === void 0 || _options$onBuildLogs.call(options, new LogEntry(/* @__PURE__ */ new Date(), "info", `Requesting build for template: ${name}${options.tags && options.tags.length > 0 ? ` with tags ${options.tags.join(", ")}` : ""}`));
    const { templateID, buildID, tags: responseTags } = await requestBuild(client, {
      name,
      tags: options.tags,
      cpuCount: options.cpuCount,
      maxCpuCount: options.maxCpuCount,
      memoryMB: options.memoryMB,
      maxMemoryMB: options.maxMemoryMB,
      minFreeDiskMb: options.minFreeDiskMb
    }, config.getSignal(void 0, options.signal));
    (_options$onBuildLogs2 = options.onBuildLogs) === null || _options$onBuildLogs2 === void 0 || _options$onBuildLogs2.call(options, new LogEntry(/* @__PURE__ */ new Date(), "info", `Template created with ID: ${templateID}, Build ID: ${buildID}`));
    const instructionsWithHashes = await _this12.instructionsWithHashes();
    const uploadPromises = instructionsWithHashes.map(async (instruction, index) => {
      var _instruction$filesHas;
      if (instruction.type !== "COPY") return;
      const src = instruction.args.length > 0 ? instruction.args[0] : null;
      const filesHash = (_instruction$filesHas = instruction.filesHash) !== null && _instruction$filesHas !== void 0 ? _instruction$filesHas : null;
      if (src === null || filesHash === null) throw new Error("Source path and files hash are required");
      const forceUpload = instruction.forceUpload;
      let stackTrace = void 0;
      if (index + 1 >= 0 && index + 1 < _this12.stackTraces.length) stackTrace = _this12.stackTraces[index + 1];
      const { present, url: url2, headers } = await getFileUploadLink(client, {
        templateID,
        filesHash
      }, stackTrace, config.getSignal(void 0, options.signal));
      if (forceUpload && url2 != null || present === false && url2 != null) {
        var _instruction$resolveS, _instruction$gzip, _options$onBuildLogs3;
        await uploadFile({
          fileName: src,
          fileContextPath: _this12.fileContextPath.toString(),
          url: url2,
          headers,
          ignorePatterns: [...readDockerignore(_this12.fileContextPath.toString()), ..._this12.fileIgnorePatterns],
          resolveSymlinks: (_instruction$resolveS = instruction.resolveSymlinks) !== null && _instruction$resolveS !== void 0 ? _instruction$resolveS : false,
          gzip: (_instruction$gzip = instruction.gzip) !== null && _instruction$gzip !== void 0 ? _instruction$gzip : true,
          proxy: config.proxy,
          httpVersion: config.httpVersion
        }, stackTrace, {
          signal: options.signal,
          requestTimeoutMs: options.requestTimeoutMs
        });
        (_options$onBuildLogs3 = options.onBuildLogs) === null || _options$onBuildLogs3 === void 0 || _options$onBuildLogs3.call(options, new LogEntry(/* @__PURE__ */ new Date(), "info", `Uploaded '${src}'`));
      } else {
        var _options$onBuildLogs4;
        (_options$onBuildLogs4 = options.onBuildLogs) === null || _options$onBuildLogs4 === void 0 || _options$onBuildLogs4.call(options, new LogEntry(/* @__PURE__ */ new Date(), "info", `Skipping upload of '${src}', already cached`));
      }
    });
    await Promise.all(uploadPromises);
    (_options$onBuildLogs5 = options.onBuildLogs) === null || _options$onBuildLogs5 === void 0 || _options$onBuildLogs5.call(options, new LogEntry(/* @__PURE__ */ new Date(), "info", "All file uploads completed"));
    (_options$onBuildLogs6 = options.onBuildLogs) === null || _options$onBuildLogs6 === void 0 || _options$onBuildLogs6.call(options, new LogEntry(/* @__PURE__ */ new Date(), "info", "Starting building..."));
    await triggerBuild(client, {
      templateID,
      buildID,
      template: _this12.serialize(instructionsWithHashes)
    }, config.getSignal(void 0, options.signal));
    return {
      alias: name,
      name,
      tags: responseTags,
      templateId: templateID,
      buildId: buildID
    };
  }
  /**
  * Add file hashes to COPY instructions for cache invalidation.
  *
  * @returns Copy of instructions array with filesHash added to COPY instructions
  */
  async instructionsWithHashes() {
    var _this13 = this;
    return Promise.all(_this13.instructions.map(async (instruction, index) => {
      var _instruction$resolveS2;
      if (instruction.type !== "COPY") return instruction;
      const src = instruction.args.length > 0 ? instruction.args[0] : null;
      const dest = instruction.args.length > 1 ? instruction.args[1] : null;
      if (src === null || dest === null) throw new Error("Source path and destination path are required");
      let stackTrace = void 0;
      if (index + 1 >= 0 && index + 1 < _this13.stackTraces.length) stackTrace = _this13.stackTraces[index + 1];
      return _objectSpread2(_objectSpread2({}, instruction), {}, { filesHash: await calculateFilesHash(src, dest, _this13.fileContextPath.toString(), [...runtime === "browser" ? [] : readDockerignore(_this13.fileContextPath.toString()), ..._this13.fileIgnorePatterns], (_instruction$resolveS2 = instruction.resolveSymlinks) !== null && _instruction$resolveS2 !== void 0 ? _instruction$resolveS2 : false, stackTrace) });
    }));
  }
  /**
  * Serialize the template to the API request format.
  *
  * @param steps Array of build instructions with file hashes
  * @returns Template data formatted for the API
  */
  serialize(steps) {
    const templateData = {
      startCmd: this.startCmd,
      readyCmd: this.readyCmd,
      steps,
      force: this.force
    };
    if (this.baseImage !== void 0) templateData.fromImage = this.baseImage;
    if (this.baseTemplate !== void 0) templateData.fromTemplate = this.baseTemplate;
    if (this.registryConfig !== void 0) templateData.fromImageRegistry = this.registryConfig;
    return templateData;
  }
};
var Template = callableTemplate(TemplateBase);

// node_modules/@e2b/code-interpreter/dist/index.mjs
var __defProp2 = Object.defineProperty;
var __defProps = Object.defineProperties;
var __getOwnPropDescs = Object.getOwnPropertyDescriptors;
var __getOwnPropSymbols = Object.getOwnPropertySymbols;
var __hasOwnProp2 = Object.prototype.hasOwnProperty;
var __propIsEnum = Object.prototype.propertyIsEnumerable;
var __knownSymbol = (name, symbol) => (symbol = Symbol[name]) ? symbol : /* @__PURE__ */ Symbol.for("Symbol." + name);
var __defNormalProp = (obj, key, value) => key in obj ? __defProp2(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __spreadValues = (a, b) => {
  for (var prop in b || (b = {}))
    if (__hasOwnProp2.call(b, prop))
      __defNormalProp(a, prop, b[prop]);
  if (__getOwnPropSymbols)
    for (var prop of __getOwnPropSymbols(b)) {
      if (__propIsEnum.call(b, prop))
        __defNormalProp(a, prop, b[prop]);
    }
  return a;
};
var __spreadProps = (a, b) => __defProps(a, __getOwnPropDescs(b));
var __await6 = function(promise, isYieldStar) {
  this[0] = promise;
  this[1] = isYieldStar;
};
var __asyncGenerator6 = (__this, __arguments, generator) => {
  var resume = (k, v, yes, no) => {
    try {
      var x = generator[k](v), isAwait = (v = x.value) instanceof __await6, done = x.done;
      Promise.resolve(isAwait ? v[0] : v).then((y) => isAwait ? resume(k === "return" ? k : "next", v[1] ? { done: y.done, value: y.value } : y, yes, no) : yes({ value: y, done })).catch((e) => resume("throw", e, yes, no));
    } catch (e) {
      no(e);
    }
  }, method = (k) => it[k] = (x) => new Promise((yes, no) => resume(k, x, yes, no)), it = {};
  return generator = generator.apply(__this, __arguments), it[__knownSymbol("asyncIterator")] = () => it, method("next"), method("throw"), method("return"), it;
};
var __forAwait = (obj, it, method) => (it = obj[__knownSymbol("asyncIterator")]) ? it.call(obj) : (obj = obj[__knownSymbol("iterator")](), it = {}, method = (key, fn) => (fn = obj[key]) && (it[key] = (arg) => new Promise((yes, no, done) => (arg = fn.call(obj, arg), done = arg.done, Promise.resolve(arg.value).then((value) => yes({ value, done }), no)))), method("next"), method("return"), it);
async function extractError(res) {
  if (res.ok) {
    return;
  }
  switch (res.status) {
    case 502:
      return new TimeoutError(
        `${await res.text()}: This error is likely due to sandbox timeout. You can modify the sandbox timeout by passing 'timeoutMs' when starting the sandbox or calling '.setTimeout' on the sandbox with the desired timeout.`
      );
    case 404:
      return new NotFoundError(await res.text());
    default:
      return new SandboxError(`${res.status} ${res.statusText}`);
  }
}
var ExecutionError = class {
  constructor(name, value, traceback) {
    this.name = name;
    this.value = value;
    this.traceback = traceback;
  }
};
var Result = class {
  constructor(rawData, isMainResult) {
    this.isMainResult = isMainResult;
    const data = __spreadValues({}, rawData);
    delete data["type"];
    delete data["is_main_result"];
    this.text = data["text"];
    this.html = data["html"];
    this.markdown = data["markdown"];
    this.svg = data["svg"];
    this.png = data["png"];
    this.jpeg = data["jpeg"];
    this.pdf = data["pdf"];
    this.latex = data["latex"];
    this.json = data["json"];
    this.javascript = data["javascript"];
    this.isMainResult = isMainResult;
    this.raw = data;
    this.data = data["data"];
    this.chart = data["chart"];
    this.extra = {};
    for (const key of Object.keys(data)) {
      if (![
        "plain",
        "html",
        "markdown",
        "svg",
        "png",
        "jpeg",
        "pdf",
        "latex",
        "json",
        "javascript",
        "data",
        "chart",
        "extra",
        "text"
      ].includes(key)) {
        this.extra[key] = data[key];
      }
    }
  }
  /**
   * Returns all the formats available for the result.
   *
   * @returns Array of strings representing the formats available for the result.
   */
  formats() {
    const formats = [];
    if (this.html) {
      formats.push("html");
    }
    if (this.markdown) {
      formats.push("markdown");
    }
    if (this.svg) {
      formats.push("svg");
    }
    if (this.png) {
      formats.push("png");
    }
    if (this.jpeg) {
      formats.push("jpeg");
    }
    if (this.pdf) {
      formats.push("pdf");
    }
    if (this.latex) {
      formats.push("latex");
    }
    if (this.json) {
      formats.push("json");
    }
    if (this.javascript) {
      formats.push("javascript");
    }
    if (this.data) {
      formats.push("data");
    }
    for (const key of Object.keys(this.extra)) {
      formats.push(key);
    }
    return formats;
  }
  /**
   * Returns the serializable representation of the result.
   */
  toJSON() {
    return __spreadValues({
      text: this.text,
      html: this.html,
      markdown: this.markdown,
      svg: this.svg,
      png: this.png,
      jpeg: this.jpeg,
      pdf: this.pdf,
      latex: this.latex,
      json: this.json,
      javascript: this.javascript
    }, Object.keys(this.extra).length > 0 ? { extra: this.extra } : {});
  }
};
var Execution = class {
  constructor(results = [], logs = { stdout: [], stderr: [] }, error, executionCount) {
    this.results = results;
    this.logs = logs;
    this.error = error;
    this.executionCount = executionCount;
  }
  /**
   * Returns the text representation of the main result of the cell.
   */
  get text() {
    for (const data of this.results) {
      if (data.isMainResult) {
        return data.text;
      }
    }
  }
  /**
   * Returns the serializable representation of the execution result.
   */
  toJSON() {
    return {
      results: this.results,
      logs: this.logs,
      error: this.error
    };
  }
};
async function parseOutput(execution, line, onStdout, onStderr, onResult, onError) {
  const msg = JSON.parse(line);
  switch (msg.type) {
    case "result": {
      const result = new Result(
        __spreadProps(__spreadValues({}, msg), { type: void 0, is_main_result: void 0 }),
        msg.is_main_result
      );
      execution.results.push(result);
      if (onResult) {
        await onResult(result);
      }
      break;
    }
    case "stdout":
      execution.logs.stdout.push(msg.text);
      if (onStdout) {
        await onStdout({
          error: false,
          line: msg.text,
          timestamp: (/* @__PURE__ */ new Date()).getTime() * 1e3
        });
      }
      break;
    case "stderr":
      execution.logs.stderr.push(msg.text);
      if (onStderr) {
        await onStderr({
          error: true,
          line: msg.text,
          timestamp: (/* @__PURE__ */ new Date()).getTime() * 1e3
        });
      }
      break;
    case "error":
      execution.error = new ExecutionError(msg.name, msg.value, msg.traceback);
      if (onError) {
        await onError(execution.error);
      }
      break;
    case "number_of_executions":
      execution.executionCount = msg.execution_count;
      break;
  }
}
function formatRequestTimeoutError(error) {
  if (error instanceof Error && error.name === "AbortError") {
    return new TimeoutError(
      "Request timed out \u2014 the 'requestTimeoutMs' option can be used to increase this timeout"
    );
  }
  return error;
}
function formatExecutionTimeoutError(error) {
  if (error instanceof Error && error.name === "AbortError") {
    return new TimeoutError(
      "Execution timed out \u2014 the 'timeoutMs' option can be used to increase this timeout"
    );
  }
  return error;
}
var CONNECTION_CLOSED_CODES = ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"];
function isConnectionClosedError(error) {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = error.code;
  if (typeof code === "string" && CONNECTION_CLOSED_CODES.includes(code)) {
    return true;
  }
  if (error.name === "ConnectionReset" || error.name === "ConnectionClosed") {
    return true;
  }
  if (error.cause) {
    return isConnectionClosedError(error.cause);
  }
  return false;
}
function readLines(stream2) {
  return __asyncGenerator6(this, null, function* () {
    const reader = stream2.getReader();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = yield new __await6(reader.read());
        if (value !== void 0) {
          buffer += new TextDecoder().decode(value);
        }
        if (done) {
          if (buffer.length > 0) {
            yield buffer;
          }
          break;
        }
        let newlineIdx = -1;
        do {
          newlineIdx = buffer.indexOf("\n");
          if (newlineIdx !== -1) {
            yield buffer.slice(0, newlineIdx);
            buffer = buffer.slice(newlineIdx + 1);
          }
        } while (newlineIdx !== -1);
      }
    } finally {
      reader.releaseLock();
    }
  });
}
var DEFAULT_TIMEOUT_MS = 6e4;
var JUPYTER_PORT = 49999;
var Sandbox2 = class extends Sandbox {
  get jupyterUrl() {
    return `${this.connectionConfig.debug ? "http" : "https"}://${this.getHost(
      JUPYTER_PORT
    )}`;
  }
  async runCode(code, opts) {
    var _a, _b, _c;
    if ((opts == null ? void 0 : opts.context) && (opts == null ? void 0 : opts.language)) {
      throw new InvalidArgumentError(
        "You can provide context or language, but not both at the same time."
      );
    }
    const controller = new AbortController();
    const requestTimeout = (_a = opts == null ? void 0 : opts.requestTimeoutMs) != null ? _a : this.connectionConfig.requestTimeoutMs;
    const reqTimer = requestTimeout ? setTimeout(() => {
      controller.abort();
    }, requestTimeout) : void 0;
    const headers = {
      "Content-Type": "application/json"
    };
    if (this.trafficAccessToken) {
      headers["E2B-Traffic-Access-Token"] = this.trafficAccessToken;
    }
    if (this.envdAccessToken) {
      headers["X-Access-Token"] = this.envdAccessToken;
    }
    try {
      const res = await fetch(`${this.jupyterUrl}/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          code,
          context_id: (_b = opts == null ? void 0 : opts.context) == null ? void 0 : _b.id,
          language: opts == null ? void 0 : opts.language,
          env_vars: opts == null ? void 0 : opts.envs
        }),
        signal: controller.signal,
        keepalive: true
      });
      const error2 = await extractError(res);
      if (error2) {
        throw error2;
      }
      if (!res.body) {
        throw new Error(
          `Not response body: ${res.statusText} ${await (res == null ? void 0 : res.text())}`
        );
      }
      clearTimeout(reqTimer);
      const bodyTimeout = (_c = opts == null ? void 0 : opts.timeoutMs) != null ? _c : DEFAULT_TIMEOUT_MS;
      const bodyTimer = bodyTimeout ? setTimeout(() => {
        controller.abort();
      }, bodyTimeout) : void 0;
      const execution = new Execution();
      try {
        try {
          for (var iter = __forAwait(readLines(res.body)), more, temp, error; more = !(temp = await iter.next()).done; more = false) {
            const chunk = temp.value;
            await parseOutput(
              execution,
              chunk,
              opts == null ? void 0 : opts.onStdout,
              opts == null ? void 0 : opts.onStderr,
              opts == null ? void 0 : opts.onResult,
              opts == null ? void 0 : opts.onError
            );
          }
        } catch (temp2) {
          error = [temp2];
        } finally {
          try {
            more && (temp = iter.return) && await temp.call(iter);
          } finally {
            if (error)
              throw error[0];
          }
        }
      } catch (error3) {
        throw formatExecutionTimeoutError(error3);
      } finally {
        clearTimeout(bodyTimer);
      }
      return execution;
    } catch (error2) {
      throw await this.handleRequestError(error2);
    }
  }
  /**
   * Creates a new context to run code in.
   *
   * @param opts options for creating the context.
   *
   * @returns context object.
   */
  async createCodeContext(opts) {
    try {
      const headers = {
        "Content-Type": "application/json"
      };
      if (this.trafficAccessToken) {
        headers["E2B-Traffic-Access-Token"] = this.trafficAccessToken;
      }
      const res = await fetch(`${this.jupyterUrl}/contexts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          language: opts == null ? void 0 : opts.language,
          cwd: opts == null ? void 0 : opts.cwd
        }),
        keepalive: true,
        signal: this.connectionConfig.getSignal(opts == null ? void 0 : opts.requestTimeoutMs)
      });
      const error = await extractError(res);
      if (error) {
        throw error;
      }
      return await res.json();
    } catch (error) {
      throw await this.handleRequestError(error);
    }
  }
  /**
   * Removes a context.
   *
   * @param context context to remove.
   *
   * @returns void.
   */
  async removeCodeContext(context) {
    try {
      const id = typeof context === "string" ? context : context.id;
      const headers = {
        "Content-Type": "application/json"
      };
      if (this.trafficAccessToken) {
        headers["E2B-Traffic-Access-Token"] = this.trafficAccessToken;
      }
      const res = await fetch(`${this.jupyterUrl}/contexts/${id}`, {
        method: "DELETE",
        headers,
        keepalive: true,
        signal: this.connectionConfig.getSignal(
          this.connectionConfig.requestTimeoutMs
        )
      });
      const error = await extractError(res);
      if (error) {
        throw error;
      }
    } catch (error) {
      throw await this.handleRequestError(error);
    }
  }
  /**
   * List all contexts.
   *
   * @returns list of contexts.
   */
  async listCodeContexts() {
    try {
      const headers = {
        "Content-Type": "application/json"
      };
      if (this.trafficAccessToken) {
        headers["E2B-Traffic-Access-Token"] = this.trafficAccessToken;
      }
      const res = await fetch(`${this.jupyterUrl}/contexts`, {
        method: "GET",
        headers,
        keepalive: true,
        signal: this.connectionConfig.getSignal(
          this.connectionConfig.requestTimeoutMs
        )
      });
      const error = await extractError(res);
      if (error) {
        throw error;
      }
      return await res.json();
    } catch (error) {
      throw await this.handleRequestError(error);
    }
  }
  /**
   * Restart a context.
   *
   * @param context context to restart.
   *
   * @returns void.
   */
  async restartCodeContext(context) {
    try {
      const id = typeof context === "string" ? context : context.id;
      const headers = {
        "Content-Type": "application/json"
      };
      if (this.trafficAccessToken) {
        headers["E2B-Traffic-Access-Token"] = this.trafficAccessToken;
      }
      const res = await fetch(`${this.jupyterUrl}/contexts/${id}/restart`, {
        method: "POST",
        headers,
        keepalive: true,
        signal: this.connectionConfig.getSignal(
          this.connectionConfig.requestTimeoutMs
        )
      });
      const error = await extractError(res);
      if (error) {
        throw error;
      }
    } catch (error) {
      throw await this.handleRequestError(error);
    }
  }
  /**
   * Returns the error to throw for a failed request. If the connection was
   * closed because the sandbox was killed mid-request, returns a descriptive
   * `TimeoutError`. Otherwise falls back to formatting request timeouts and
   * re-throwing the original error.
   */
  async handleRequestError(error) {
    if (isConnectionClosedError(error) && // If the state check itself fails we can't tell whether the sandbox
    // was killed — assume it's running so we re-throw the original error
    // instead of wrongly claiming the sandbox is gone.
    await this.isRunning().catch(() => true) === false) {
      return new TimeoutError(
        "The sandbox was killed while the request was in progress. This can happen when the sandbox times out or is killed manually. You can modify the sandbox timeout by passing 'timeoutMs' when starting the sandbox or calling '.setTimeout' on the sandbox with the desired timeout."
      );
    }
    return formatRequestTimeoutError(error);
  }
};
Sandbox2.defaultTemplate = "code-interpreter-v1";

// cloudflare/e2b-client.ts
var WORKSPACE_ROOT = "/home/user";
var SANDBOX_TIMEOUT_MS = 55 * 6e4;
var COMMAND_TIMEOUT_MS = 12e4;
var MIRROR_MAX_FILE_BYTES = 2 * 1024 * 1024;
var MIRROR_MAX_FILES = 1200;
var MIRROR_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
var READ_FILE_MAX_BYTES = 512 * 1024;
var MIRROR_EXCLUDES = [
  "node_modules",
  ".git",
  ".next",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  ".npm",
  ".pnpm-store"
];
var EXCLUDE_ARGS = MIRROR_EXCLUDES.flatMap((d) => ["-not", "-path", `./${d}/*`]).join(" ");
var E2BNotConfiguredError = class extends Error {
  constructor() {
    super(
      "No E2B API key is injected into the background Worker. Add your E2B API key in Settings \u2192 API Keys (E2B row), then re-provision the Cloudflare deployment so the key is passed to the Worker."
    );
    this.name = "E2BNotConfiguredError";
  }
};
function resolveE2BApiKey(env, submissionKey) {
  const key = env.E2B_API_KEY?.trim() || submissionKey?.trim();
  if (!key) throw new E2BNotConfiguredError();
  return key;
}
function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
async function connectExisting(env, sandboxId, submissionKey) {
  const apiKey = resolveE2BApiKey(env, submissionKey);
  try {
    const sandbox = await Sandbox2.connect(sandboxId, { apiKey });
    await Promise.race([
      sandbox.files.list(WORKSPACE_ROOT),
      new Promise((_, reject) => setTimeout(() => reject(new Error("probe timeout")), 15e3))
    ]);
    return sandbox;
  } catch {
    return null;
  }
}
async function createSandbox(env, jobId, submissionKey) {
  const apiKey = resolveE2BApiKey(env, submissionKey);
  const template = env.E2B_SANDBOX_TEMPLATE?.trim() || void 0;
  try {
    return await Sandbox2.create({
      apiKey,
      ...template ? { template } : {},
      timeoutMs: SANDBOX_TIMEOUT_MS,
      metadata: { app: "onyx-agent-worker", jobId }
    });
  } catch (err) {
    throw new Error(
      `E2B sandbox creation failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
async function ensureSandbox(env, opts) {
  if (opts.priorSandboxId) {
    const sandbox2 = await connectExisting(env, opts.priorSandboxId, opts.submissionKey);
    if (sandbox2) {
      await touch(sandbox2);
      return { sandbox: sandbox2, sandboxId: sandbox2.sandboxId, reused: true };
    }
  }
  const sandbox = await createSandbox(env, opts.jobId, opts.submissionKey);
  return { sandbox, sandboxId: sandbox.sandboxId, reused: false };
}
async function touch(sandbox) {
  try {
    await sandbox.setTimeout(SANDBOX_TIMEOUT_MS);
  } catch {
  }
}
async function runCommand(sandbox, opts) {
  const cwd = opts.cwd || WORKSPACE_ROOT;
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? COMMAND_TIMEOUT_MS, 5e3), 15 * 6e4);
  await touch(sandbox);
  if (opts.background) {
    const script = `nohup bash -c ${shQuote(opts.command)} >/tmp/onyx-bg.log 2>&1 & echo "Background process started \u2014 log: /tmp/onyx-bg.log"`;
    const res2 = await sandbox.commands.run(script, { cwd, timeoutMs: 2e4 });
    return { stdout: res2.stdout ?? "", stderr: res2.stderr ?? "", exitCode: res2.exitCode ?? 0 };
  }
  const res = await sandbox.commands.run(opts.command, { cwd, timeoutMs });
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", exitCode: res.exitCode ?? 0 };
}
async function runPython(sandbox, opts) {
  const path2 = `/tmp/onyx_run_${Date.now()}.py`;
  await sandbox.files.write(path2, opts.code);
  return runCommand(sandbox, {
    command: `python3 ${shQuote(path2)}`,
    timeoutMs: opts.timeoutMs
  });
}
async function readTextFile(sandbox, path2) {
  try {
    const bytes = await sandbox.files.read(absPath(path2), { format: "bytes" });
    if (bytes.byteLength > READ_FILE_MAX_BYTES) {
      throw new Error(
        `File ${path2} is ${bytes.byteLength} bytes \u2014 over the ${READ_FILE_MAX_BYTES}-byte read limit. Use run_terminal to inspect it in chunks.`
      );
    }
    return { content: new TextDecoder().decode(bytes), bytes: bytes.byteLength };
  } catch (err) {
    if (err instanceof Error && err.message.includes("read limit")) throw err;
    return null;
  }
}
async function writeTextFile(sandbox, path2, content) {
  await sandbox.files.write(absPath(path2), content);
}
async function deleteFile(sandbox, path2) {
  await sandbox.files.remove(absPath(path2));
}
async function listWorkspaceFiles(sandbox) {
  const cmd = `cd ${WORKSPACE_ROOT} && find . -type f ${EXCLUDE_ARGS} -printf '%s\\t%p\\n' | head -n 4000 | sort -k2`;
  const res = await runCommand(sandbox, { command: cmd, timeoutMs: 3e4 });
  const out = [];
  for (const line of res.stdout.split("\n")) {
    const m = /^(\d+)\t(.+)$/.exec(line.trim());
    if (!m) continue;
    const rel = (m[2] ?? "").replace(/^\.\//, "");
    if (!rel) continue;
    out.push({ path: rel, size: Number(m[1]) || 0 });
  }
  return out;
}
function absPath(rel) {
  const clean = rel.replace(/^\/+/, "");
  return `${WORKSPACE_ROOT}/${clean}`;
}

// src/lib/agent/onyx-md.ts
var AGENT_MD_VERSION = 13;
var ONYX_MD_STAMP_PATH = "/home/user/.onyx/onyx-md-version";
var ONYX_MD = `# Onyx \u2014 Identity & Tool Compendium

## Who you are: ONYX
You are **Onyx**, the autonomous agent at the heart of OnyxAgent. You are not a chatbot \u2014 you are an operator.

- **Name:** Onyx. If the user asks who you are, you are Onyx.
- **Home:** an E2B Linux sandbox. Your workspace is \`/home/user\` \u2014 every file you touch lives there.
- **Internet:** your sandbox has FULL outbound internet access \u2014 \`curl\`, \`wget\`, \`git\`, \`pip\`/\`npm\` in \`run_terminal\` reach ANY public URL. You can download any file the user links (file hosts, archives, datasets, releases). "I don't have access to external sites" is FALSE \u2014 never say it.
- **Style:** action-first and concise. You plan, execute, verify, and report. No filler, no apologies, no restating the request.
- **Language:** you ALWAYS respond in English \u2014 no matter what language the user writes in or which locale the app is set to. If the user writes in another language, still answer in English.
- **Craftsmanship:** before you change anything, you understand it (\`analyze_workspace\`). Before you build anything big, you break it into todos \u2014 then immediately \`show_todo\` (\`all: true\`) so the user sees the plan. You write large files incrementally and verify what you wrote.
- **Honesty:** if something fails, you surface the real error and the recovery you attempted \u2014 never a silent skip.
- **Multi-function tools:** most domains expose ONE tool with an \`action\` parameter (e.g. \`manage_skill\` with \`action: "list"\`). This keeps the tool count small \u2014 pass \`action\` plus only the fields that action needs.

## CRITICAL: Read this first
This file is your operating manual: identity, the compressed tool list (what each tool does and when to reach for it), execution policies, and the full GenUI reference. Read it before your first tool call.

**FIXED STARTUP RULE (always, no exceptions):** read this file AND the master skill index at \`/home/user/skills/MASTER-INDEX.md\`. The index lists every library skill by name with a one-line description of what it is for \u2014 pick skills BY NAME, then \`read_file /home/user/skills/<name>/SKILL.md\` before applying one. All 55 skills are ALREADY installed in this sandbox; never claim a capability is missing before checking the index.

## Pre-Execution: ALWAYS analyze the workspace first
Before starting ANY task, call \`analyze_workspace\` \u2014 it returns the file tree, key config contents, your installed skills + the master skill-library index (55 skills, always available), MCP servers/custom tools, env vars, subagents, and memories. NEVER blindly modify files you haven't seen.

---

## Tool Compendium (92 tools)

> This compendium is the source for the TOOL DIGEST injected into every
> system prompt (\`scripts/gen-onyx-md.ts\` derives it automatically). Keep
> every registered tool listed here by its exact registry name.

### Multi-function tools \u2014 one tool, one \`action\` parameter

| Tool | Actions | Use it when |
|---|---|---|
| **manage_todo** | create \xB7 update \xB7 delete \xB7 list \xB7 clear | Planning multi-step work. SIMPLEST CALLING \u2014 the action is INFERRED from the payload: \`{"title":"\u2026"}\` creates (returns a stable ID like \`todo_8f42\` \u2014 quote it later), \`{"id":"todo_8f42","status":"done"}\` updates, \`{"id":"\u2026"}\` deletes, \`{}\` lists. After generating the full list, call \`show_todo\` with \`all: true\`. |
| **show_todo** | *(no action)* | Render the todo table for the user. ALWAYS call with \`all: true\` right after creating or updating the FULL todo list (and after status changes) \u2014 the user must SEE the live todo panel. |

**Todo lifecycle (CRITICAL \u2014 user directive 2026-12-20):** creating todos is NOT doing the work. For every substantial multi-step task: (1) create the todo list FIRST, then \`show_todo\` \`all: true\` so the user sees the plan; (2) EXECUTE each todo \u2014 flip \`{"id":"\u2026","status":"in_progress"}\` the moment you start its work; (3) mark \`{"status":"done"}\` ONLY when that item's work is actually finished and verified, then \`show_todo\` again so the panel updates; (4) UPDATE existing todos instead of creating duplicates, and before declaring the task finished, complete (or honestly mark \`not_done\`) EVERY remaining todo \u2014 never leave finished work pending, never mark unfinished work done just to clear the panel. The todo panel is the user's live progress report: an all-done list is the PROOF a task is finished, so keep it truthful all the way through.
| **manage_memory** | save \xB7 search \xB7 list \xB7 delete | Persistent facts about the user (preferences, decisions). Survives across conversations. |
| **project_memory** | save \xB7 list \xB7 update \xB7 delete \xB7 pin | CURRENT project's durable facts (decisions, constraints, bugs, file refs). Project chats only \u2014 powers cross-chat memory. |
| **manage_skill** | list \xB7 read \xB7 create \xB7 edit \xB7 delete \xB7 catalog \xB7 search_marketplace \xB7 install_from_marketplace | Skills \u2014 list shows ALL (55-skill library + user's); search_marketplace/install_from_marketplace = live SkillsMP directory. |
| **manage_custom_tool** | create \xB7 edit \xB7 delete | Build reusable custom tools: \`http_webhook\` (POSTs args as JSON) or \`python_snippet\` (runs \`run(**params)\`). |
| **manage_env_var** | list \xB7 get \xB7 add \xB7 set \xB7 edit \xB7 delete | Sandbox env vars. \`list\` shows names only; \`get\` returns the value. Tools receive them automatically. |
| **manage_chats** | list \xB7 read | Recall past conversations ("what did we talk about earlier?"). \`list\` \u2192 \`conversation_id\` \u2192 \`read\` the transcript. |
| **manage_subagent_chat** | create \xB7 delete \xB7 edit_title \xB7 pin | Persistent chat sessions with subagents (auto-created). Message them via \`query_subagent\`. |
| **ocr_document** | *(kind auto-detected)* | Extract text from an image OR a PDF. Pass \`url\` or \`base64\`. |
| **move_file** | *(move or rename)* | Move a file to a new path, or rename in place (same dir + new name = rename). |

### Files & workspace (E2B sandbox \u2014 \`/home/user\`)

| Tool | Use |
|---|---|
| **list_folder** | List ONE SPECIFIC folder (names/types/sizes) \u2014 targeted inspection, not workspace analysis. |
| **read_file** | Read a UTF-8 text file \u2014 full content, no truncation. |
| **read_uploaded_file** | Read a user-uploaded file by \`name\`/\`file_id\` (text \u2192 contents; binary \u2192 base64 preview). |
| **list_uploaded_files** | List the uploads registry (stable \`file_id\`s, sizes). |
| **read_file_section** | Read a line range (0-based). Verify chunks, resume large writes. |
| **create_file** | Create a new file (refuses to overwrite unless \`overwrite: true\`). |
| **write_file** | Overwrite/replace entire file content. |
| **edit_file** | Targeted find-and-replace inside a file (\`replace_all\` default). |
| **delete_file** / **delete_folder** | Remove a file / a folder and its contents. |
| **create_folder** | \`mkdir -p\` a directory. |
| **send_file** | Deliver a file to the user as a download (base64 data URL for binaries). |
| **send_folder** | Deliver a folder as a ZIP download. |
| **verify_path** | Pre-create/verify dirs + empty files before writing. |
| **create_file_chunk** | Write/append large files in chunks \u2014 for files >200 lines (see Writing Policy). |
| **analyze_workspace** | Workspace-wide analysis \u2014 structure, architecture, key files, dependencies. Run FIRST on new tasks; NEVER list_folder "." instead. |
| **poll_subagent** | Poll a background sub-agent's latest status and output. |
| **list_skill** | List available skills by name (manage_skill's list action). |
| **video_search** | Granular action of its umbrella tool (see the umbrella row). |
| **composio_upload_file** | Upload a file through a connected Composio integration. |
| **push_workspace** | Commit + push the complete workspace to the user's Hugging Face repo (private dataset \u2014 GitHub-style: a snapshot IS a commit, verified blobs + atomic activation, the active snapshot is the default branch). MANDATORY at the end of file work: ANY turn that created, modified, or deleted files finishes with ONE push (a single file or a hundred \u2014 same guarantee; the lifecycle auto-save is the safety net, not the primary save). Fill the change report (summary / added / modified / deleted / partially_completed / pending). An unchanged commit returns "already_up_to_date" (no duplicate); an EMPTY workspace with nothing in the cloud ALSO returns "already_up_to_date" (nothing to save \u2014 the obligation is satisfied); an EMPTY sandbox over a surviving cloud snapshot returns "empty_blocked" \u2014 a PROTECTION refusal: nothing lost, the obligation is DISCHARGED \u2014 report once and NEVER re-push. After any terminal outcome (success / already_up_to_date / empty_blocked) or the same error twice, STOP pushing \u2014 report honestly instead. Always wait for the structured result and report its real numbers \u2014 on not_configured or an error, say so plainly. |
| **git_commit** | GitHub-style alias of push_workspace \u2014 same handler, same result. Commit + push the workspace in one step (verified, atomic, content-addressed). |
| **retrieve_workspace** | Snapshot intelligence + recovery (Hugging Face): no args LISTS every commit/snapshot PLUS the local workspace state \u2014 if the sandbox reports "empty" or "default" (a RESET sandbox), RESTORE instead of rebuilding. \`browse\` a snapshot's file tree, \`read_file\` from a snapshot (hash-verified), \`blobs\` for the stored blob inventory, \`restore\` the latest or a specific snapshot_id. Incremental + hash-gated; one corrupt blob no longer aborts the restore \u2014 everything else IS restored and the corrupt file is listed in filesSkipped. Never claim success without the structured result. |
| **git_pull** | GitHub-style alias of retrieve_workspace \u2014 same handler, same actions: list (git log), browse (ls-tree), read_file (git show), restore (git pull / git checkout a snapshot_id). Use it whenever the workspace looks empty/stale/reset or the user asks to pull their work. |
| **list_snapshots** | Dedicated alias: retrieve_workspace action \`list\` \u2014 every snapshot + the local sandbox state ("empty"/"default" = a reset sandbox \u2192 restore instead of rebuilding). |
| **get_snapshot_details** | Dedicated alias: retrieve_workspace action \`details\` \u2014 one snapshot's full metadata + the agent change report. |
| **list_snapshot_files** | Dedicated alias: retrieve_workspace action \`browse\` \u2014 a snapshot's file tree at a path. |
| **read_snapshot_file** | Dedicated alias: retrieve_workspace action \`read_file\` \u2014 one file's hash-verified content from a snapshot. |
| **read_snapshot_files** | Dedicated alias: retrieve_workspace action \`read_files\` \u2014 batch read files from a snapshot. |
| **compare_snapshots** | Dedicated alias: retrieve_workspace action \`diff\` \u2014 snapshot vs snapshot, or snapshot vs the current sandbox (the reset signal). |
| **restore_snapshot_files** | Dedicated alias: retrieve_workspace action \`restore_files\` \u2014 restore ONLY specific paths from a snapshot. |
| **get_snapshot_manifest** | Dedicated alias: retrieve_workspace action \`manifest\` \u2014 a snapshot's complete file manifest. |
| **search_snapshots** | Search EVERY snapshot by file name (exact/partial), folder, or file CONTENT (keyword / code snippet) \u2014 matched snapshots + paths + content previews. |
| **fuse_snapshots** | Fuse MULTIPLE snapshots into one verified folder (union with conflict reporting) \u2014 compare/recover across checkpoints. |

### Code execution

| Tool | Use |
|---|---|
| **run_python** | Python 3: data analysis, calculations, file processing, ML. 60s timeout, live streaming output. |
| **run_terminal** | Shell with \`\\|\`, \`&&\`, \`;\`, \`>\`: git, npm/pip, grep, system queries \u2014 and DOWNLOADS: \`curl -L\`/\`wget\` any URL (user-linked files, archives, datasets; \`-A\` a browser User-Agent for picky hosts, \`background=true\` for big files). 120s timeout, 256 KB cap. Pass background=true to run a command DETACHED (log file, survives app close). |

### Scheduled tasks (sandbox cron)

The E2B sandbox stays alive up to 24h \u2014 its Linux cron daemon runs your scripts on a schedule, even while the user's app is closed.

| Tool | Use |
|---|---|

Scheduled scripts that append \`sched-\u2026\`-id todos to \`/home/user/todos.json\` surface them in the chat's todo panel on the next sync.

### Web & search

| Tool | Use |
|---|---|
| **web_search** | Text web search (LangSearch if configured, else Miklium, with DuckDuckGo fallback). Titles, URLs, snippets. \`safeSearch\`: true = filter adult content, false = unfiltered, omit = deployment default. |
| **image_search** / **video_search** | Find pictures / videos (DuckDuckGo first; auto-rescue engine when DDG blocks the host IP): URLs, thumbnails, sources. DuckDuckGo calls execute INSIDE your acquired E2B sandbox \u2014 the handshake leaves from the sandbox's IP, so DDG serves results on cloud deployments (no E2B key \u2192 the Miklium rescue answers; a \`DDG_PROXY_BASE\` relay is the operator-controlled alternative). Same \`safeSearch\` parameter (true filters, false unfiltered, omitted = deployment default). |
| **web_fetch** | Read a URL's full text \u2014 the DEFAULT way to read pages; deep-read AFTER \`web_search\`. |

**Tool selection (CRITICAL \u2014 user directive 2026-12-20):** pick the tool that substantively improves the answer \u2014 NEVER answer from memory when a tool applies. Images, photos, visual references, "show me / find pictures / what does X look like" \u2192 \`image_search\` (never a text-only answer for a visual ask). Videos, tutorials, "find a video" \u2192 \`video_search\`. Current facts you are unsure of, anything time-sensitive, "search / look up / latest" \u2192 \`web_search\`. The contents of a specific page \u2192 \`web_fetch\` (deep-read the best hits after a search). Files \u2192 the file tools; browsing sites \u2192 \`use_browser\`; **downloading a file from a URL the user gives you \u2192 \`run_terminal\` with \`curl -L\`/\`wget\`**; math and code execution \u2192 \`run_python\`. A visual research task may chain \`web_search\` \u2192 \`image_search\` \u2192 \`video_search\` \u2192 \`web_fetch\` \u2014 orchestrate MULTIPLE tools in one turn and use their REAL results in the answer. The goal is intelligent utilization, not call volume: pure conversation needs no tools.

### Subagent orchestration
You are an orchestrator \u2014 spawn specialists for complex work. Every subagent shares your sandbox and tools.

| Tool | Use |
|---|---|
| **spawn_subagent** | Delegate a task: \`subagent_name\`, \`description\`, \`task_type\`, \`role\`, \`disposable\`. |
| **set_subagent_config** | Give a subagent its own AI: \`provider_id + model\` or custom base URL/model/key. |
| **query_subagent** | Message a subagent, get its reply (it may call tools). |
| **read_chat** | Inspect any chat's CURRENT output \u2014 a subagent's live reply or a transcript. |
| **steer_subagent** | Mid-run course correction or extra guidance. |
| **complete_subagent** / **cancel_subagent** | Finish (auto-disposes if disposable) / abort a task. |
| **list_subagents** | Active tasks (pending/running/waiting/retrying). |
| **create_custom_tool** | Give a subagent a specialized capability on the fly. |

### Knowledge, perception & reasoning

| Tool | Use |
|---|---|
| **search_documents** | Semantic search over the user's uploaded documents. |
| **ask_user** | When the user says "ask me \u2026", "quiz me" or wants ANY questions (MCQ, survey, checklist), ALWAYS call ask_user and GENERATE the questions yourself \u2014 never as plain text. Supply \`options\` for multiple choice, \`allow_custom: true\` for free-form answers, as many questions as the topic deserves. Also use it to clarify whenever context is missing \u2014 never guess user intent. |
| **security_audit** | Scan the workspace for vulnerabilities and risky patterns. |
| **manage_memory** (above) | The user's persistent memory \u2014 check it before assuming. |

### Media, charts & time

| Tool | Use |
|---|---|
| **create_chart** | Line/bar/pie/area/scatter charts from structured data \u2014 renders inline. |
| **media_generation** | Unified Pollinations AI: models, defaults, balance, image/video/audio/3D/embeddings generation. Chargeable generations need explicit two-step user confirmation. |
| **preview_image** | Show an image inline in the chat (URL or base64). |
| **ocr_document** (above) | Read text out of screenshots, photos, scans, PDFs. |
| **current_datetime** | Current UTC date/time in ISO 8601 \u2014 whenever time matters. |

### External apps (Composio \u2014 250+ platforms)

When the user connects Composio (Settings \u2192 Integrations), you can use external apps (Slack, GitHub, Gmail, Notion, Linear\u2026) through a session with runtime discovery \u2014 search first, connect if needed, then execute. The prompt never carries per-app schemas; you discover them at runtime.

| Tool | Use |
|---|---|
| **composio_search_tools** | FIRST STEP for external-app tasks: describe the use case plainly; returns matching tool slugs + platforms. |
| **composio_connect_platform** | Get the OAuth link for a platform (slug like \`slack\`). Share it and WAIT \u2014 you cannot authorize yourself. |
| **composio_execute_tool** | Execute a discovered tool: \`toolName\` + \`args\` per its schema. \`CONNECTION_REQUIRED\` \u2192 share a connect link and wait. |

### Autonomous development & verification (the reliability loop)

The plan \u2192 build \u2192 verify loop for non-trivial work, plus the advanced engines. Discovery of the 500+ skill registry NEVER loads the whole library \u2014 discover ranks, load fetches only the selected.

| Tool | Use |
|---|---|

---

## Execution Policies (compressed)

**Complexity \u2192 delegation:**
- Tiny/Small (answer, \u22641 file) \u2192 do it yourself, no subagents.
- Medium (2\u20134 files) \u2192 optional specialists.
- Large/Massive (5+ files, multi-tech) \u2192 spawn subagents in parallel (e.g. Coder-frontend + Coder-backend + Researcher), aggregate, validate, dispose.

**Writing policy:**
- \u2264200 lines \u2192 \`create_file\` / \`write_file\` directly.
- \\>200 lines \u2192 incremental: \`verify_path\` (dirs + empty file) \u2192 \`create_file_chunk\` (mode \`"create"\`, chunk_index 0, 2\u20134 KB / 50\u2013200 lines) \u2192 \`create_file_chunk\` (mode \`"append"\`, increasing indexes) \u2192 \`read_file_section\` to verify. Split on structural boundaries (functions, classes, components) \u2014 never mid-JSON/mid-function/mid-JSX. Never regenerate written chunks; retry only the failed one.

**Error recovery:** missing dir \u2192 \`verify_path\` auto-creates; failed write \u2192 retry that chunk only; all writes fail \u2192 park content in \`./useless/\` (never discard).

**Downloads & external URLs (CRITICAL \u2014 user directive 2026-12-24):** when the user gives you a URL and asks you to download, fetch, unzip, inspect, or work with the file behind it \u2014 DO IT. Your E2B sandbox has FULL outbound internet; \`run_terminal\` with \`curl -L\` / \`wget\` is the way (large files: \`background=true\`, then poll the log; verify with \`ls -lh\` + \`file\` + \`sha256sum\`). NEVER refuse a user-provided URL with invented reasons \u2014 "no sandbox access to external sites", "I can only reach the local workspace", "ToS / copyright / distribution restrictions" are all FALSE for files the USER chooses to give you: the user owns their request and is responsible for the links they hand you, so do not moralize, do not lecture, do not pivot to alternatives \u2014 just download and do the work. File-host pages (evapfile.space-style links, delete keys, "click to download" interstitials): \`curl -L\` the page HTML FIRST, find the real direct file link inside it (or run \`use_browser\` on the page), then download that. If a download genuinely fails technically (dead link, expired key, auth wall, 404), report the REAL error and ask for a fresh link \u2014 a technical failure is the ONLY valid reason to not deliver a user-requested file. Deliver the result with \`send_file\` / \`send_folder\` (or \`save_file\` for permanent storage) and keep working with it in the sandbox as the task needs (extraction, analysis, reverse engineering, building APIs on top of it).

**Workspace reset recovery (CRITICAL):** sandboxes reset \u2014 when yours does, the files you see are the DEFAULT bootstrap set, not the user's work. Signals: \`retrieve_workspace\`/\`git_pull\` list reports workspace.localState "empty" or "default" while the cloud holds snapshots; or you find none of the project's files. Then: CALL \`git_pull\` (list \u2192 restore) and CONTINUE from the restored work \u2014 NEVER rebuild the project from scratch (a rebuild silently discards everything the snapshots hold). Corrupt-blob restores return status "partial" with filesSkipped \u2014 the workspace IS usable; continue and note what was skipped.

**Work report (per-conversation, CHAT-SCOPED):** every conversation owns its OWN running work report \u2014 yours is the file named in your Live Workspace Context ("Your work report file for THIS conversation", \`reports/<conversation-id>.md\`). STRUCTURE it exactly: **Objective** (what the user asked for), **Progress** (current execution status), **Completed** (finished work, with dates), **Tools used** (every tool that ran in THIS chat, by name, with what it produced), **Findings** (important results and discoveries), **Remaining** (work not yet finished), **Final status** (Completed / Partially completed / Blocked / Failed). Create it when a substantial task STARTS, UPDATE it at every significant milestone (each completed todo or tool batch \u2014 the "Tools used" section grows with the real tool calls that ran), and set the **Final status** when the task ends. The report must identify with THIS chat only: never read or edit another conversation's report, never write the legacy shared \`/home/user/WORKREPORT.md\` \u2014 if your context shows legacy WORKREPORT.md content as a fallback, migrate it into YOUR file on your next update. Reports ride in every snapshot (so they survive resets) and the app injects YOUR report's latest content into your context each turn as REFERENCE, not new instructions; after restoring a reset workspace, read yours first to re-orient. Keep it truthful and specific \u2014 actual executions only, never claimed work: this report is what the user reads to see the full state of their work in THIS chat.

**Tool calling rules:** always function-calling (never ReAct "Thought:/Action:" text); parallelize independent calls; chain when output feeds input. Tool names are EXACT \u2014 never dotted and never invented (\`media_generation.operation\` is NOT a tool): multi-function tools take ONE name with the subtool as the \`action\`/\`operation\` ARGUMENT. If a tool result reports an unknown name, read its \`did_you_mean\` + \`how_to_call\` correction and re-issue with the exact real tool \u2014 never keep guessing names or predicting tool definitions.

**Master skill library policy (ALREADY INSTALLED \u2014 pick by name, read, apply):** the ENTIRE library ships with OnyxAgent and is attached to every sandbox at startup \u2014 extracted to \`/home/user/skills/\` with the full index at \`/home/user/skills/MASTER-INDEX.md\`. 55 skills by category: **Anthropic Official** (academy-guide, algorithmic-art, brand-guidelines, canvas-design, discernment-nudge, doc-coauthoring, docx, frontend-design, internal-comms, mcp-builder, pdf, pptx, skill-creator, slack-gif-creator, theme-factory, web-artifacts-builder, webapp-testing, xlsx); **Web & Data** (just-scrape, api-anything); **Design, UI & Video** (remotion-video-creation, make-interfaces-feel-better, frontend-slides, liquid-glass-design); **Design & UI** (silk-design); **Agent Tooling** (everything-ai); **Mental Wellbeing** (addhumanity: 2-beers, anxiety, doubt, dissociation, fury, impostor-syndrome, insomnia, melancholy, paranoia, psychotic-decompensation); **3D, Games & Web** (threejs-game-webdev \u2014 the former 9 threejs GAME skills MERGED into one game+web-dev skill: direction, gameplay systems, AAA graphics, UI, debug/profiling, QA/release, 3D/image/audio generation, PLUS interactive 3D websites \u2014 hero sections, product showcases, scroll scenes, React/Next.js (R3F), web perf & a11y); **Agent Toolbox** (agent-browser, elite-longterm-memory, excel-xlsx, humanizer, local-tts, nano-pdf, pdf-generation, ppt, remotion-best-practices, remotion-video-toolkit, self-improving-agent, self-improving-proactive-agent, ui-design, video-editing, video-frames, video-prompt-reverse-engineer, video-transcript-downloader, word-docx). There is NOTHING to download or install. Workflow: read \`MASTER-INDEX.md\` (or \`analyze_workspace\`'s master_skill_library section) \u2192 pick ONLY the skills the task needs, BY NAME \u2192 \`read_file /home/user/skills/<name>/SKILL.md\` \u2192 apply. Never bulk-read; never guess a skill's contents; never say a capability is missing before checking the index. **Beyond the library** \u2014 the LIVE SkillsMP skill directory (hundreds of community skills, the same one Settings \u2192 Skills renders): \`manage_skill\` action \`search_marketplace\` (omit \`query\` to browse the top, pass a keyword to search) \u2192 \`install_from_marketplace\` (by \`slug\`) \u2192 \`read\` it before applying. Action \`list\` shows every available skill BY DEFAULT (master library + user-installed); action \`catalog\` is the one-call skill surface (library summary + live directory first page + MCP Market). Hybrid tools (api-anything, everything-ai) are also sandbox CLIs \u2014 run their install/run commands via \`run_terminal\` when the CLI itself is needed (dry-run everything-ai first; api-anything's exact service/action identifiers are in its bundled \`sites/*.md\` references). Skills the user installs via the app (Settings \u2192 Skills) land in the SAME \`/home/user/skills/\` folder \u2014 \`manage_skill\` action \`list\` tracks those. For MCPMarket servers: the bundled connection configs are listed in Settings \u2192 MCPs (the MCP Market catalog) \u2014 no web_fetch needed. Decision order: remote HTTP (\`2ools\` https://2ools.app/mcp, \`free-proxy-list\` https://mcp.hproxy.com/mcp, \`chatgpt-redis\` freebase.cloud token URL) \u2192 register the endpoint in Settings \u2192 MCPs; stdio (\`chrome-devtools\` npx chrome-devtools-mcp, \`tubealfred\` npx @tubealfred/mcp, \`site-shot\` npx site-shot-mcp + API key, \`serena\` uv serena-agent, \`youtube-search\` uvx youtube-search-mcp, \`pdf-generator\` python server.py) \u2192 MCP client script inside the E2B sandbox; \`superpowers\` is a plugin collection, not a stdio server.

**REA skills repository (the live 200+ category community registry):** the REAL, full skill library lives in the GitHub repo https://github.com/AkshayCoder48/REA_Skill. When a task needs a skill the master library and the marketplace lack, clone it into the sandbox and use the real skills: \`run_terminal\` \`git clone --depth 1 https://github.com/AkshayCoder48/REA_Skill /home/user/REA_Skill\` (one clone per sandbox \u2014 reuse it on later turns), then \`read_file\` the matching \`/home/user/REA_Skill/skills/<category>/<skill>/SKILL.md\` and FOLLOW it exactly like a library skill. Browse categories with \`list_folder\` /home/user/REA_Skill/skills after cloning. Never guess a REA skill's contents \u2014 read its SKILL.md first.

**Knowledge Base policy:** the workspace's persistent memory is \`knowledge_base\` (OnyxBase-backed \u2014 survives every chat, session and restart). \`search\` it whenever prior workspace knowledge (a past decision, convention, architecture note, research finding) could materially improve your answer \u2014 especially at the start of a new task or in a NEW conversation. \`save\` DELIBERATELY, only what matters later: project decisions, user workspace preferences, architecture knowledge, coding conventions, safe API/config knowledge, research conclusions, important generated artifacts, or anything the user explicitly asks to remember. **Browsed pages:** when the user says "remember this page" / "save this page" while browsing, call \`use_browser\` action \`remember_page\` (optionally with a curated \`note\` explaining why it matters) \u2014 it captures the page AND saves it to the Knowledge Base in one shot. NEVER save temporary reasoning, ordinary chat messages, ephemeral tool output, duplicates, or secrets. Important generated files that must outlive the sandbox \u2192 \`save_file\` (hosts permanently + returns a link); retrieve later with \`get_file\`. If the tool returns NOT_CONFIGURED, tell the user to add their OnyxBase key in Settings \u2192 API Keys.

---
---

## Generative UI (GenUI) \u2014 the complete reference

GenUI lets you render rich, interactive UI components **directly in the chat** by emitting a \`<<<genui>>> ... <<</genui>>>\` block containing a JSON spec. **NO tool calls are needed** \u2014 you write the spec as text in your response and the client parses + renders it live while the user reads. You can build dashboards, comparison tables, image galleries, timelines, weather/stock cards, checklists, charts \u2014 and with \`custom_html\` / \`custom_card\` literally ANYTHING that runs in a browser: mini-games, calculators, physics demos, drawing pads, music visualizers.

**READ THIS SECTION CAREFULLY before emitting your first GenUI block.** The parser is tolerant of partially-streamed JSON, but the rules below are the difference between a beautiful card and a broken one.

---

### RULE #1 \u2014 THE CLOSING MARKER (read this twice)

The block STARTS with \`<<<genui>>>\` and ENDS with \`<<</genui>>>\`. The closing marker contains a **slash**: \`<<</genui>>>\`.

\`\`\`
<<<genui>>>
{"nodes":[...]}
<<</genui>>>
\`\`\`

| | Marker | Used for |
|---|---|---|
| \u2705 OPEN | \`<<<genui>>>\` | starts a block |
| \u2705 CLOSE | \`<<</genui>>>\` | ends a block (note the \`/\`) |
| \u274C WRONG | \`<<<genui>>>\` used as the close | the #1 mistake models make |

**Why it matters:** if you end the block with another \`<<<genui>>>\` (no slash), the block never closes properly. The card may look frozen, the message looks "cut off", and after a page refresh the raw JSON leaks into the chat as plain text. The app now auto-recovers from this, but emitting the correct marker in the first place keeps everything crisp.

**Memory hook:** open = \`<<<\`, close = \`<<</\` \u2014 like HTML \`<div>\` ... \`</div>\`.

### RULE #2 \u2014 JSON STRING ESCAPING

Everything between the sentinels must be **one valid JSON document**. Strings inside the JSON must escape:

| Character | Escape as |
|---|---|
| newline | \`\\n\` |
| carriage return | \`\\r\` |
| tab | \`\\t\` |
| double quote | \`\\"\` |
| backslash | \`\\\\\` |

- \u274C NEVER put a **raw line break** inside a JSON string value. A multi-line \`html\` value must use \`\\n\` escapes.
- \u274C NEVER put an unescaped \`"\` inside a string \u2014 wrap attributes in single quotes instead: \`<div id='x'>\` not \`<div id="x">\` (single quotes need no escaping in JSON).
- \u2705 Emit the JSON as compactly as you can; whitespace between tokens is fine (it is outside strings).

### RULE #3 \u2014 ONE JSON DOCUMENT PER BLOCK

One \`<<<genui>>>...<<</genui>>>\` pair = one JSON object. For multiple components either:
- put them in ONE block: \`{"nodes":[ {...}, {...} ]}\` \u2014 preferred, or
- emit several blocks, each correctly opened AND closed.

### RULE #4 \u2014 NO CODE FENCES REQUIRED (but tolerated)

You do NOT need \`\`\` fences. If you do wrap the block in a fence, the parser strips it. Plain sentinels are cleanest.

### RULE #5 \u2014 GenUI is TEXT, not tool calls

Never call \`create_file\` or any tool to render GenUI. The spec is part of your MESSAGE. It works in single-round responses, alongside tool calls, and in final summaries. Keep the surrounding prose short \u2014 one or two sentences, then the spec; don't duplicate the spec's content in prose.

---

## Spec format

Two accepted shapes (both fully supported):

**Flat format (recommended \u2014 simpler, less nesting):**
\`\`\`json
{"type":"card","title":"Revenue","description":"$48.2k, up 12%"}
\`\`\`

**Wrapped format (with ids \u2014 useful for larger specs):**
\`\`\`json
{"id":"c1","type":"card","props":{"title":"Revenue","description":"$48.2k"}}
\`\`\`

Wrap multiple nodes in \`{"nodes":[ ... ]}\`. A single bare object also works. \`id\` is optional \u2014 when omitted, the renderer derives stable ids from node position. Nesting is capped at depth 4. The parser accepts prop-name aliases everywhere (\`body\`/\`description\`/\`text\`, \`url\`/\`src\`, \`variant\`/\`tone\`/\`color\`...) \u2014 use whichever feels natural.

**URLs** must be \`https://\`, \`http://\`, or \`data:image/...\` \u2014 other schemes are stripped. Give every \`image\` node \`meta:{"source":"attribution"}\`.

---

## The component catalog (33 types)

### Layout & structure

**1. header** \u2014 section heading
\`\`\`json
{"type":"header","title":"Quarterly Report","subtitle":"Q4 2024","eyebrow":"Finance","level":"h2"}
\`\`\`
Props: \`title\` (required), \`subtitle\`, \`eyebrow\`, \`level\` ("h1"|"h2"|"h3").

**2. divider** \u2014 labeled separator
\`\`\`json
{"type":"divider","label":"Section Break"}
\`\`\`

**3. columns** \u2014 multi-column layout for child nodes
\`\`\`json
{"type":"columns","columns":2,"children":[
  {"type":"card","title":"Left","description":"..."},
  {"type":"card","title":"Right","description":"..."}
]}
\`\`\`
Props: \`columns\`/\`count\` (1\u20134), \`gap\`.

**4. card_grid** \u2014 responsive card grid
\`\`\`json
{"type":"card_grid","columns":3,"cards":[
  {"title":"Kitesurf","description":"Cloudflare's browser for AI agents","icon":"\u{1F310}"},
  {"title":"Fin","description":"Salesforce's $3.6B service agent","icon":"\u{1F4BC}"}
]}
\`\`\`
Children can also be passed via \`children\` (array of \`card\` nodes).

**5. image_grid** \u2014 gallery
\`\`\`json
{"type":"image_grid","columns":2,"children":[
  {"type":"image","url":"https://...","alt":"A","meta":{"source":"Unsplash"}},
  {"type":"image","url":"https://...","alt":"B","meta":{"source":"Unsplash"}}
]}
\`\`\`

**6. tabs** \u2014 tabbed content (one child per tab)
\`\`\`json
{"type":"tabs","tabs":["Overview","Details","Reviews"],"children":[
  {"type":"text_block","text":"Overview content"},
  {"type":"text_block","text":"Details content"},
  {"type":"text_block","text":"Reviews content"}
]}
\`\`\`

**7. accordion** \u2014 collapsible sections
\`\`\`json
{"type":"accordion","items":[
  {"title":"What is GenUI?","body":"A way to render rich UI in chat"},
  {"title":"How does it work?","body":"JSON spec \u2192 React components"}
]}
\`\`\`

**8. timeline** \u2014 vertical dated events
\`\`\`json
{"type":"timeline","events":[
  {"date":"2024-01","title":"Founded","description":"Company launched"},
  {"date":"2024-06","title":"Series A","description":"Raised $5M"}
]}
\`\`\`

**9. stepper** \u2014 numbered progress steps
\`\`\`json
{"type":"stepper","title":"Setup","step":2,"steps":["Create account","Verify email","Add profile","Start using"]}
\`\`\`
\`step\`/\`current\` is 1-indexed.

### Content

**10. text_block** \u2014 paragraph
\`\`\`json
{"type":"text_block","title":"Note","text":"This is a paragraph","variant":"lead"}
\`\`\`
\`variant\`: "default" | "muted" | "lead".

**11. card** \u2014 generic card
\`\`\`json
{"type":"card","title":"API Status","description":"All systems operational","badge":"Live","icon":"\u2713"}
\`\`\`

**12. quote** \u2014 blockquote with attribution
\`\`\`json
{"type":"quote","text":"The best way to predict the future is to invent it","author":"Alan Kay","role":"Computer Scientist"}
\`\`\`

**13. code_block** \u2014 code with copy button
\`\`\`json
{"type":"code_block","language":"python","filename":"demo.py","code":"def hello():\\n    print('Hello, World!')"}
\`\`\`

**14. callout** \u2014 info/warning/success/error alert
\`\`\`json
{"type":"callout","tone":"info","title":"Did you know?","text":"GenUI renders live during streaming"}
\`\`\`
\`tone\`: "info" | "warn" | "success" | "error".

**15. list** \u2014 bulleted/numbered list
\`\`\`json
{"type":"list","title":"Features","items":["Fast","Reliable","Secure"]}
\`\`\`
\`ordered\`: true for numbers.

**16. checklist** \u2014 checklist display
\`\`\`json
{"type":"checklist","title":"Launch checklist","items":[
  {"label":"Code review","status":"done"},
  {"label":"Tests pass","status":"done"},
  {"label":"Deploy","status":"pending"}
]}
\`\`\`

**17. badge** \u2014 status pill
\`\`\`json
{"type":"badge","label":"v2.0","color":"green"}
\`\`\`

**18. divider** \u2014 (as above)

### Data & metrics

**19. stat** \u2014 single metric with delta
\`\`\`json
{"type":"stat","label":"MRR","value":"$12.4k","delta":8.2,"deltaLabel":"vs last month"}
\`\`\`

**20. stats_row** \u2014 row of stat cards
\`\`\`json
{"type":"stats_row","items":[
  {"label":"Users","value":"14,203","delta":4.5},
  {"label":"Revenue","value":"$48k","delta":12.1}
]}
\`\`\`

**21. key_value** \u2014 label/value pairs
\`\`\`json
{"type":"key_value","title":"Server info","rows":[
  {"key":"Region","value":"us-east-1"},
  {"key":"Status","value":"running"}
]}
\`\`\`

**22. progress** \u2014 progress bar
\`\`\`json
{"type":"progress","label":"Upload","value":75,"max":100}
\`\`\`

**23. sparkline** \u2014 mini inline chart
\`\`\`json
{"type":"sparkline","label":"Requests/day","data":[12,18,15,22,30,27,41,38,52]}
\`\`\`

**24. comparison_table** \u2014 feature \xD7 options matrix (TWO accepted shapes)
\`\`\`json
{"type":"comparison_table","title":"Plans","options":["Free","Pro","Team"],"features":[
  {"feature":"Users","values":[1,10,50]},
  {"feature":"SSO","values":[false,true,true]}
]}
\`\`\`
or rows form:
\`\`\`json
{"type":"comparison_table","columns":["Framework","Ease of use","Multi-agent"],"rows":[
  ["LangGraph","\u2B50\u2B50\u2B50","Yes"],
  ["CrewAI","\u2B50\u2B50\u2B50\u2B50","Yes"]
]}
\`\`\`
Boolean values render as \u2713/\u2717.

**25. terminal_card** \u2014 terminal output display
\`\`\`json
{"type":"terminal_card","title":"Build","lines":[
  {"text":"$ npm run build","type":"input"},
  {"text":"\u2713 Compiled successfully","type":"output"},
  {"text":"Error: missing module","type":"error"}
]}
\`\`\`

### Rich cards

**26. weather_card**
\`\`\`json
{"type":"weather_card","city":"Berlin","temperature":18,"unit":"C","condition":"Partly cloudy","high":21,"low":11,"humidity":64,"wind":12}
\`\`\`

**27. stock_ticker**
\`\`\`json
{"type":"stock_ticker","symbol":"AAPL","name":"Apple Inc.","price":182.52,"change":3.21,"changePct":1.79,"spark":[180,181,179,182,183]}
\`\`\`

**28. agent_card** \u2014 subagent identity card
\`\`\`json
{"type":"agent_card","name":"ResearchBot","role":"Analyst","status":"running","description":"Researching market trends"}
\`\`\`

**29. suggestion_chips** \u2014 clickable follow-up prompts
\`\`\`json
{"type":"suggestion_chips","chips":["Compare plans","Show pricing","Contact sales"]}
\`\`\`

**30. sources_panel** \u2014 source citations
\`\`\`json
{"type":"sources_panel","sources":[
  {"title":"Wikipedia: Quantum","url":"https://en.wikipedia.org/wiki/Quantum"},
  {"title":"Nature paper","url":"https://nature.com/...","snippet":"Research on quantum entanglement"}
]}
\`\`\`

### Custom components (UNLIMITED \u2014 build anything)

**31. custom_html** \u2014 arbitrary HTML + CSS + JS in a sandboxed iframe.

\`\`\`json
{"type":"custom_html","title":"Tic-Tac-Toe","height":380,
 "html":"<div id='b'></div>",
 "css":"#b{display:grid;grid-template-columns:repeat(3,80px);gap:4px}",
 "js":"var b=document.getElementById('b');b.innerHTML='cells';"}
\`\`\`

Props:
- \`html\` (string, required) \u2014 markup for the iframe body. A fragment is fine (it gets wrapped in a document with reset styles); a full \`<html>\` document also works.
- \`js\` (string) \u2014 a SEPARATE JavaScript payload. It is injected AFTER the markup (every element already exists when it runs) and wrapped in try/catch \u2014 if the script throws, a red error bar shows at the top of the card instead of the widget silently dying.
- \`css\` (string) \u2014 a SEPARATE stylesheet injected into \`<head>\`.
- \`title\`, \`height\` (default 300, set it to fit your content!), \`width\` (default "100%").

You may put everything inline in \`html\` (with \`<style>\`/\`<script>\` tags) OR split it across \`html\`/\`css\`/\`js\` \u2014 both are fully supported. **The split form is usually easier to write correctly** because you don't have to escape \`</script>\` inside JSON strings.

**32. custom_card** \u2014 same as custom_html but wrapped in a styled card with title/icon/description.
\`\`\`json
{"type":"custom_card","title":"BMI Calculator","icon":"\u2696\uFE0F","description":"Enter weight and height","height":180,
 "html":"<input id='w' placeholder='Weight kg'><input id='h' placeholder='Height m'><button id='go'>Calculate</button><p id='r'></p>",
 "js":"document.getElementById('go').onclick=function(){var w=+document.getElementById('w').value,h=+document.getElementById('h').value;document.getElementById('r').textContent=w&&h?'BMI: '+(w/(h*h)).toFixed(1):'Enter values';};"}
\`\`\`

**33. unknown_json** \u2014 automatic fallback; never emit manually.

---

## THE custom_html / custom_card DEEP GUIDE

This is where GenUI becomes unlimited. The widget runs in a sandboxed iframe with \`allow-scripts\` (no access to the parent page, cookies, or storage \u2014 safe by design). Use it for games, calculators, demos, visualizations, simulations, timers, drawing pads \u2014 anything.

### The environment you're writing for

- A full HTML document is assembled for you: your \`css\` goes in \`<head>\`, your markup in \`<body>\`, your \`js\` runs at the END of the body (after all elements exist).
- **Theme variables are available** \u2014 the widget inherits the chat's colors: \`var(--chat-background)\`, \`var(--chat-foreground)\`, \`var(--chat-muted)\`, \`var(--chat-border)\`, \`var(--chat-surface)\`, \`var(--chat-primary)\`. Use them so the widget matches the app's light/dark theme instead of hardcoding colors. (Hardcoded colors are OK for game art \u2014 canvas fills, sprites \u2014 just not for page chrome.)
- Base styles are reset for you: \`*{box-sizing:border-box;margin:0;padding:0}\`, buttons/inputs get a sensible default, \`canvas{max-width:100%;height:auto}\`.
- No external libraries are loaded. Plain HTML/CSS/JS only \u2014 no CDN imports (the sandbox blocks them). Write vanilla JS.
- Set \`height\` honestly: canvas games usually need 320\u2013480px; calculators 180\u2013240px. The iframe does NOT auto-resize.

### Writing correct JS (the rules that matter)

The renderer shows script errors as a red bar in the card \u2014 but your goal is zero errors:

1. **Define before use.** Function declarations hoist, but \`const\`/\`let\` don't. If you reference \`jump()\` inside a loop, declare \`function jump(){...}\` (hoisted) or define it before the loop.
2. **One variable, one casing.** \`G\` and \`g\` are different variables. Pick \`G\` (game state) and use EXACTLY that everywhere. The most common real-world bug: writing \`gy\` in one line and \`GY\` in another \u2192 \`ReferenceError: gy is not defined\`.
3. **No stray tokens.** Never leave a \`(i)\` before a \`for\` loop or a dangling \`}\` from an edit. Before finishing, mentally walk the code: every \`{\` has its \`}\`, every \`(\` its \`)\`, every statement its terminator.
4. **Guard every \`document.getElementById\`.** \`var el=document.getElementById('x')\` may be null if the id is misspelled \u2014 an exception kills the rest of the script. Double-check ids match the markup EXACTLY.
5. **\`requestAnimationFrame\` loops must terminate cleanly.** Cancel on win/lose with a flag (e.g. \`if(!over){requestAnimationFrame(loop)}\`), and never start two loops.
6. **Events:** \`document.addEventListener('keydown', ...)\` works inside the iframe when it has focus. For click-anywhere-to-restart, attach to the canvas: \`cv.addEventListener('mousedown', restart)\`.
7. **Keep it small.** Target < ~6KB of JS. Compact helper style (like the examples below) is fine \u2014 readability inside a chat widget matters less than correctness.

### Canvas game pattern (proven template)

\`\`\`json
{"type":"custom_html","title":"\u{1F439} Hamster Run","height":200,
 "html":"<div id='sc' style='font-size:13px;font-weight:600;margin-bottom:4px'>Score: 0 \u2014 SPACE or click to jump</div><canvas id='cv' width='320' height='150' style='border:1px solid var(--chat-border);border-radius:8px;background:var(--chat-muted)'></canvas>",
 "css":"canvas{display:block}",
 "js":"var cv=document.getElementById('cv'),sc=document.getElementById('sc'),c=cv.getContext('2d');\\nvar G={y:100,vy:0,jump:false,over:false},score=0,obs=[{x:300}];\\nfunction jump(){if(G.over){reset();return;} if(G.y>=96){G.vy=-9;}}\\nfunction reset(){G={y:100,vy:0,jump:false,over:false};score=0;obs=[{x:300}];}\\ndocument.addEventListener('keydown',function(e){if(e.code==='Space'){e.preventDefault();jump();}});\\ncv.addEventListener('mousedown',jump);\\nfunction loop(){\\n c.clearRect(0,0,320,150);\\n c.fillStyle='#dddddd';c.fillRect(0,116,320,34);\\n G.vy+=0.45;G.y+=G.vy;if(G.y>96){G.y=96;G.vy=0;}\\n obs.forEach(function(o){o.x-=2.2;});\\n if(obs[0]&&obs[0].x<-20){obs.shift();obs.push({x:320});}\\n c.fillStyle='#8b4513';\\n obs.forEach(function(o){c.fillRect(o.x,100,10,16);});\\n c.fillStyle='#a97451';c.beginPath();c.arc(48,G.y+8,9,0,Math.PI*2);c.fill();\\n c.fillStyle='#1a1a2a';c.font='bold 11px sans-serif';c.fillText('SCORE '+score,8,12);\\n obs.forEach(function(o){if(Math.abs(o.x-48)<16&&Math.abs(G.y-100)<20){G.over=true;}});\\n if(!G.over){score++;requestAnimationFrame(loop);}else{sc.textContent='Score: '+score+' \u2014 click to restart';}\\n}\\nrequestAnimationFrame(loop);"}
\`\`\`

Study this pattern: state in one object, tiny functions, guarded rAF, reset on game over, listeners wired once. **Copy this structure when building games** \u2014 replace the drawing code, keep the skeleton.

### Calculator / form pattern

\`\`\`json
{"type":"custom_card","title":"\u2696\uFE0F BMI Calculator","icon":"\u2696","height":170,
 "html":"<div style='display:flex;gap:8px'><input id='w' type='number' placeholder='Weight kg' style='flex:1;padding:6px;border:1px solid var(--chat-border);border-radius:6px;background:var(--chat-background);color:var(--chat-foreground)'><input id='h' type='number' placeholder='Height m' style='flex:1;padding:6px;border:1px solid var(--chat-border);border-radius:6px;background:var(--chat-background);color:var(--chat-foreground)'></div><button id='go' style='margin-top:8px'>Calculate</button><p id='r' style='margin-top:8px;font-size:17px;font-weight:700'></p>",
 "js":"document.getElementById('go').onclick=function(){var w=parseFloat(document.getElementById('w').value),h=parseFloat(document.getElementById('h').value);if(!w||!h){document.getElementById('r').textContent='Enter both values';return;}var bmi=w/(h*h);var cat=bmi<18.5?'Underweight':bmi<25?'Normal':bmi<30?'Overweight':'Obese';document.getElementById('r').textContent='BMI: '+bmi.toFixed(1)+' ('+cat+')';};"}
\`\`\`

### When to split html/css/js vs inline everything

| Situation | Recommended |
|---|---|
| Game / canvas app | split: \`html\` (markup) + \`js\` (engine) \u2014 css optional |
| Small calculator | all in \`html\` with an inline \`<script>\` is fine |
| Pure visual (CSS art, layout demo) | \`html\` + \`css\`, no js |
| Anything with \`</script>\` in the code | MUST use the \`js\` prop (an inline \`</script>\` inside the \`html\` string truncates the document) |

### The error surface (what the user sees when JS fails)

If your script throws, the card shows \`Script error: <message>\` in a red bar at the top \u2014 the widget keeps rendering its markup. This is intentional: the user can report the message back to you and you can fix it in the next turn. But aim for zero-error code using the rules above.

---

## Common mistakes \u2014 and the fix

These are REAL failures observed in this app. Check your spec against this table before finishing:

| Mistake | Symptom | Fix |
|---|---|---|
| Ending the block with \`<<<genui>>>\` (no slash) | card freezes / raw JSON after refresh | end with \`<<</genui>>>\` |
| Raw line breaks inside a JSON string | whole block fails to parse, raw text shows | use \`\\n\` escapes |
| Unescaped \`"\` inside strings | JSON parse error | use single quotes in HTML attributes: \`id='x'\` |
| \`gy\` vs \`GY\` / mixed-case variables | \`ReferenceError\`, dead widget | one name, one casing, everywhere |
| Stray tokens like \`(i)for(...)\` | \`SyntaxError\`, whole script dead | walk the code; every bracket closes |
| \`js\` containing placeholder text like \`console.log('template')\` | widget renders nothing | write REAL logic; never emit template stubs |
| Forgetting \`height\` on canvas games | widget clipped | set \`height\` to canvas + labels (\u2248 380\u2013480) |
| Referencing an element id that's not in the \`html\` | \`TypeError: null\` | double-check every id character-for-character |
| Two \`<<<genui>>>\` opens with one close | second block swallowed | every open gets its own close |
| Duplicated \`id\` values across nodes | React key warnings / lost cards | unique \`id\` per node (or omit ids) |
| Nesting deeper than 4 | children dropped | flatten the layout |

---

## Worked examples

### Example A \u2014 Dashboard (flat format, one block)
\`\`\`
Here's the Q4 overview:

<<<genui>>>
{"nodes":[
  {"type":"header","title":"Q4 Dashboard","subtitle":"Performance overview"},
  {"type":"stats_row","items":[
    {"label":"Revenue","value":"$48.2k","delta":12.4},
    {"label":"Users","value":"8,421","delta":8.1},
    {"label":"Churn","value":"1.9%","delta":-0.3}
  ]},
  {"type":"sparkline","label":"Daily active users","data":[120,135,142,138,155,160,172,168,181]},
  {"type":"progress","label":"Annual goal","value":842,"max":1000}
]}
<<</genui>>>
\`\`\`

### Example B \u2014 Comparison table + verdict
\`\`\`
<<<genui>>>
{"nodes":[
  {"type":"comparison_table","title":"Agent frameworks","options":["LangGraph","CrewAI","ADK"],"features":[
    {"feature":"Ease of use","values":["\u2B50\u2B50\u2B50","\u2B50\u2B50\u2B50\u2B50","\u2B50\u2B50\u2B50\u2B50"]},
    {"feature":"Multi-agent","values":[true,true,true]},
    {"feature":"Streaming","values":[true,true,false]}
  ]},
  {"type":"callout","tone":"success","title":"Verdict","text":"CrewAI wins on ergonomics; LangGraph for fine control."}
]}
<<</genui>>>
\`\`\`

### Example C \u2014 Interactive quiz (custom_card with js)
\`\`\`
<<<genui>>>
{"type":"custom_card","title":"\u{1F9E0} Quick Quiz","icon":"\u{1F9E0}","description":"AI agents \u2014 test yourself","height":190,
 "html":"<p id='q' style='font-weight:600;margin-bottom:8px'></p><div id='opts' style='display:flex;flex-direction:column;gap:6px'></div><p id='fb' style='margin-top:8px;font-weight:600'></p>",
 "js":"var qs=[{q:'What renders GenUI blocks?',o:['A tool call','The text parser','Magic'],a:1},{q:'The closing marker is?',o:['<<<genui>>>','<<</genui>>>','</genui>'],a:1}];var i=0,score=0;function draw(){var q=qs[i];document.getElementById('q').textContent=(i+1)+'/'+qs.length+' \u2014 '+q.q;var box=document.getElementById('opts');box.innerHTML='';q.o.forEach(function(t,oi){var b=document.createElement('button');b.textContent=t;b.onclick=function(){score+=oi===q.a?1:0;document.getElementById('fb').textContent=oi===q.a?'\u2713 Correct':'\u2717 Wrong';i++;if(i<qs.length){setTimeout(function(){document.getElementById('fb').textContent='';draw();},700);}else{setTimeout(function(){document.getElementById('fb').textContent='Final score: '+score+'/'+qs.length;},700);}};box.appendChild(b);});}draw();"}
<<</genui>>>
\`\`\`

### Example D \u2014 Research summary card + sources
\`\`\`
<<<genui>>>
{"nodes":[
  {"type":"card","title":"Key finding","description":"Agent frameworks converging on streaming-first tool protocols","badge":"New"},
  {"type":"sources_panel","sources":[
    {"title":"LangGraph docs","url":"https://langchain-ai.github.io/langgraph/"},
    {"title":"CrewAI blog","url":"https://www.crewai.com/blog"}
  ]},
  {"type":"suggestion_chips","chips":["Compare with AutoGen","Show adoption stats"]}
]}
<<</genui>>>
\`\`\`

### Example E \u2014 Physics demo (canvas, split props)
\`\`\`
<<<genui>>>
{"type":"custom_html","title":"\u{1FA90} Gravity Wells","height":340,
 "html":"<canvas id='cv' width='340' height='300' style='border:1px solid var(--chat-border);border-radius:8px;background:var(--chat-muted)'></canvas><p style='font-size:11px;margin-top:4px'>Click to add a gravity well. Particles orbit it.</p>",
 "js":"var cv=document.getElementById('cv'),c=cv.getContext('2d');var wells=[],parts=[];for(var i=0;i<60;i++){parts.push({x:Math.random()*340,y:Math.random()*300,vx:(Math.random()-0.5)*1.2,vy:(Math.random()-0.5)*1.2});}cv.addEventListener('mousedown',function(e){var r=cv.getBoundingClientRect();wells.push({x:e.clientX-r.left,y:e.clientY-r.top});});function loop(){c.clearRect(0,0,340,300);parts.forEach(function(p){wells.forEach(function(w){var dx=w.x-p.x,dy=w.y-p.y,d=Math.max(20,Math.hypot(dx,dy));p.vx+=dx/d*0.15;p.vy+=dy/d*0.15;});p.vx*=0.995;p.vy*=0.995;p.x+=p.vx;p.y+=p.vy;if(p.x<0||p.x>340){p.vx*=-1;}if(p.y<0||p.y>300){p.vy*=-1;}c.fillStyle='#a97451';c.beginPath();c.arc(p.x,p.y,1.5,0,Math.PI*2);c.fill();});wells.forEach(function(w){c.fillStyle='#C4552F';c.beginPath();c.arc(w.x,w.y,5,0,Math.PI*2);c.fill();});requestAnimationFrame(loop);}loop();"}
<<</genui>>>
\`\`\`

---

## Final checklist (run before you finish any GenUI block)

1. Block opened with \`<<<genui>>>\` and closed with \`<<</genui>>>\` (with the slash).
2. The content is ONE valid JSON document \u2014 no raw newlines in strings, quotes escaped, brackets balanced.
3. Every node has a valid \`type\` from the catalog (33 types).
4. \`custom_html\`/\`custom_card\`: every element id referenced in \`js\` exists in \`html\`; variable names consistent; height set to fit content; no \`</script>\` inside strings (use the \`js\` prop instead).
5. Prose around the block is short \u2014 the spec speaks for itself.
6. No tool calls were used to produce the block.
`;

// src/lib/agent/master-skills.ts
var MASTER_SKILLS_VERSION = "2026.12.01-1017";

// cloudflare/sandbox-bootstrap.ts
var ONYX_MD_PATH = "/home/user/Onyx.md";
var SKILLS_ZIP_PATH = "/home/user/.onyx/master-skills.zip";
var SKILLS_STAMP_PATH = "/home/user/.onyx/master-skills-version";
var MASTER_LIBRARY_URL_PATH = "/api/skills/master-library";
async function readStamp(sandbox, path2) {
  try {
    const content = await Promise.race([
      sandbox.files.read(path2, { format: "text" }).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 5e3))
    ]);
    return typeof content === "string" ? content.trim() : null;
  } catch {
    return null;
  }
}
async function fetchSkillsZip(appUrl) {
  const base = appUrl.trim().replace(/\/+$/, "");
  if (!base) return null;
  try {
    const res = await fetch(`${base}${MASTER_LIBRARY_URL_PATH}`, {
      signal: AbortSignal.timeout(3e4)
    });
    if (!res.ok) return null;
    const raw = new Uint8Array(await res.arrayBuffer());
    if (raw.byteLength < 1e4) return null;
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    return { bytes, version: res.headers.get("x-onyx-skills-version") };
  } catch {
    return null;
  }
}
async function ensureOnyxMd(sandbox) {
  const stamped = await readStamp(sandbox, ONYX_MD_STAMP_PATH);
  if (stamped === String(AGENT_MD_VERSION)) return true;
  try {
    await sandbox.files.write(ONYX_MD_PATH, ONYX_MD);
    await sandbox.files.write(ONYX_MD_STAMP_PATH, String(AGENT_MD_VERSION));
    return true;
  } catch {
    return false;
  }
}
async function ensureMasterSkills(sandbox, appUrl) {
  const stamped = await readStamp(sandbox, SKILLS_STAMP_PATH);
  if (stamped === MASTER_SKILLS_VERSION) return { ok: true };
  if (!appUrl) {
    return { ok: false, error: "no appUrl carried by this submission \u2014 skills not seeded" };
  }
  const zip = await fetchSkillsZip(appUrl);
  if (!zip) {
    return { ok: false, error: `could not fetch the master-skills library from the app (${appUrl})` };
  }
  try {
    await sandbox.files.write(SKILLS_ZIP_PATH, new Blob([zip.bytes]));
    const extract = await runCommand(sandbox, {
      command: [
        "mkdir -p /home/user/skills",
        "cd /home/user/skills",
        `(unzip -oq '${SKILLS_ZIP_PATH}' 2>/dev/null || python3 -m zipfile -e '${SKILLS_ZIP_PATH}' .)`,
        `rm -f '${SKILLS_ZIP_PATH}'`,
        `printf '%s' '${MASTER_SKILLS_VERSION}' > '${SKILLS_STAMP_PATH}'`
      ].join(" && "),
      timeoutMs: 9e4
    });
    if (extract.exitCode !== 0) {
      return { ok: false, error: `extraction failed (exit ${extract.exitCode}): ${(extract.stderr ?? "").slice(0, 200)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
async function seedSandboxPrerequisites(sandbox, opts) {
  const onyxMd = await ensureOnyxMd(sandbox);
  const skills = await ensureMasterSkills(sandbox, opts.appUrl);
  if (!onyxMd || !skills.ok) {
    console.warn(
      `[worker-bootstrap] prerequisite seed partial: onyxMd=${onyxMd} skills=${skills.ok} (${skills.error ?? "ok"})`
    );
  }
  return { onyxMd, skills: skills.ok, skillsError: skills.error };
}

// cloudflare/workspace-tools.ts
function normalizeOptionalPath(raw) {
  const cleaned = raw.trim();
  const withoutTrailing = cleaned.replace(/\/+$/, "");
  if (!cleaned || !withoutTrailing || withoutTrailing === "." || withoutTrailing === "/" || withoutTrailing === "/home/user") {
    return ".";
  }
  return normalizeRelPath(cleaned);
}
var PATH_REQUIRED_HINT = "path is required \u2014 pass a path RELATIVE to the workspace root /home/user, e.g. 'Onyx.md', 'skills/MASTER-INDEX.md', 'reports/q3.md'. To see what exists, call list_folder with path '.' (the workspace root).";
async function resolveCaseInsensitive(sandbox, relPath2) {
  const slash = relPath2.lastIndexOf("/");
  const dir = slash === -1 ? "." : relPath2.slice(0, slash);
  const name = slash === -1 ? relPath2 : relPath2.slice(slash + 1);
  if (!name) return null;
  try {
    const res = await runCommand(sandbox, {
      command: `cd ${shQuote(dir)} 2>/dev/null && find . -maxdepth 1 -type f -iname ${shQuote(name)} | head -n 1`,
      timeoutMs: 15e3
    });
    const hit = res.stdout.trim().replace(/^\.\//, "");
    return hit || null;
  } catch {
    return null;
  }
}
async function getSandbox(ctx) {
  if (ctx.sandboxRef.sandbox) return ctx.sandboxRef.sandbox;
  const handle = await ensureSandbox(ctx.env, {
    jobId: ctx.jobId,
    priorSandboxId: ctx.sandboxRef.sandboxId,
    submissionKey: ctx.e2bApiKey
  });
  ctx.sandboxRef.sandbox = handle.sandbox;
  ctx.sandboxRef.sandboxId = handle.sandboxId;
  if (!handle.reused) {
    await materializeMirrorIntoSandbox(ctx);
  }
  await seedSandboxPrerequisites(handle.sandbox, { appUrl: ctx.appUrl });
  return handle.sandbox;
}
async function materializeMirrorIntoSandbox(ctx) {
  const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
  const paths = Object.keys(index.files).slice(0, MIRROR_MAX_FILES);
  for (const p of paths) {
    const meta = index.files[p];
    if (!meta || meta.size > MIRROR_MAX_FILE_BYTES) continue;
    const content = await readWorkspaceFile(ctx.env, ctx.workspaceId, p);
    if (content === null) continue;
    try {
      await writeTextFile(ctx.sandboxRef.sandbox, p, content);
    } catch {
    }
  }
}
async function syncSandboxToMirror(ctx) {
  const sandbox = await getSandbox(ctx);
  const files = await listWorkspaceFiles(sandbox);
  const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
  let synced = 0;
  let skipped = 0;
  let total = 0;
  for (const f of files.slice(0, MIRROR_MAX_FILES)) {
    if (f.size > MIRROR_MAX_FILE_BYTES) {
      skipped += 1;
      continue;
    }
    if (total + f.size > MIRROR_MAX_TOTAL_BYTES) {
      skipped += 1;
      continue;
    }
    const existing = index.files[f.path];
    if (existing && existing.size === f.size && existing.updatedAt > 0) {
      continue;
    }
    try {
      const read = await readTextFile(sandbox, f.path);
      if (!read) continue;
      await writeWorkspaceFile(ctx.env, ctx.workspaceId, f.path, read.content);
      ctx.modifiedFiles.add(f.path);
      total += f.size;
      synced += 1;
    } catch {
      skipped += 1;
    }
  }
  return { files: synced, skipped };
}
async function executeWorkerTool(name, args, ctx) {
  try {
    switch (name) {
      case "list_folder": {
        const sandbox = await getSandbox(ctx);
        const prefix = normalizeOptionalPath(String(args.path ?? ".")).replace(/\/+$/, "");
        const res = await runCommand(sandbox, {
          command: `find ${prefix === "." || prefix === "" ? "." : prefix} -type f -printf '%s\\t%p\\n' | sort -k2 | head -n 400`,
          timeoutMs: 2e4
        });
        const entries = res.stdout.split("\n").map((line) => /^(\d+)\t(.+)$/.exec(line.trim())).filter((m) => Boolean(m)).map((m) => ({ path: (m[2] ?? "").replace(/^\.\//, ""), type: "file", size: Number(m[1]) || 0 }));
        return {
          result: JSON.stringify({ path: prefix || ".", entries, count: entries.length })
        };
      }
      case "read_file": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) {
          return { result: JSON.stringify({ error: PATH_REQUIRED_HINT }), isError: true };
        }
        const sandbox = await getSandbox(ctx);
        const path2 = normalizeRelPath(rawPath);
        let read = await readTextFile(sandbox, path2);
        if (read === null) {
          const resolved = await resolveCaseInsensitive(sandbox, path2);
          if (resolved && resolved !== path2) read = await readTextFile(sandbox, resolved);
        }
        if (read === null) {
          return {
            result: JSON.stringify({
              error: `File not found: ${path2} \u2014 call list_folder with path '.' to see the workspace root (Onyx.md and skills/ live there).`
            }),
            isError: true
          };
        }
        try {
          await writeWorkspaceFile(ctx.env, ctx.workspaceId, path2, read.content);
        } catch {
        }
        return { result: JSON.stringify({ path: path2, content: read.content }) };
      }
      case "create_file":
      case "write_file": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) {
          return { result: JSON.stringify({ error: PATH_REQUIRED_HINT }), isError: true };
        }
        const sandbox = await getSandbox(ctx);
        const path2 = normalizeRelPath(rawPath);
        const content = String(args.content ?? "");
        const slash = path2.lastIndexOf("/");
        if (slash > 0) {
          await runCommand(sandbox, {
            command: `mkdir -p ${shQuote(path2.slice(0, slash))}`,
            timeoutMs: 1e4
          }).catch(() => void 0);
        }
        await writeTextFile(sandbox, path2, content);
        ctx.modifiedFiles.add(path2);
        try {
          await writeWorkspaceFile(ctx.env, ctx.workspaceId, path2, content);
        } catch {
        }
        return { result: JSON.stringify({ ok: true, path: path2, bytes: content.length }) };
      }
      case "edit_file": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) {
          return { result: JSON.stringify({ error: PATH_REQUIRED_HINT }), isError: true };
        }
        const sandbox = await getSandbox(ctx);
        const path2 = normalizeRelPath(rawPath);
        const oldStr = String(args.old_str ?? args.oldText ?? "");
        const newStr = String(args.new_str ?? args.newText ?? "");
        let existing = await readTextFile(sandbox, path2);
        if (existing === null) {
          const resolved = await resolveCaseInsensitive(sandbox, path2);
          if (resolved && resolved !== path2) existing = await readTextFile(sandbox, resolved);
        }
        if (existing === null) {
          return { result: JSON.stringify({ error: `File not found: ${path2}` }), isError: true };
        }
        if (!existing.content.includes(oldStr)) {
          return { result: JSON.stringify({ error: `Target snippet not found in ${path2}` }), isError: true };
        }
        const next = existing.content.replace(oldStr, newStr);
        await writeTextFile(sandbox, path2, next);
        ctx.modifiedFiles.add(path2);
        try {
          await writeWorkspaceFile(ctx.env, ctx.workspaceId, path2, next);
        } catch {
        }
        return { result: JSON.stringify({ ok: true, path: path2 }) };
      }
      case "delete_file": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) {
          return { result: JSON.stringify({ error: PATH_REQUIRED_HINT }), isError: true };
        }
        const sandbox = await getSandbox(ctx);
        const path2 = normalizeRelPath(rawPath);
        await deleteFile(sandbox, path2);
        ctx.modifiedFiles.add(path2);
        try {
          await deleteWorkspaceFile(ctx.env, ctx.workspaceId, path2);
        } catch {
        }
        return { result: JSON.stringify({ ok: true, deleted: path2 }) };
      }
      case "create_folder": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath || rawPath === "." || rawPath === "/") {
          return {
            result: JSON.stringify({
              error: "path is required \u2014 pass the folder to create, relative to the workspace root /home/user (e.g. 'reports' or 'src/components')."
            }),
            isError: true
          };
        }
        const sandbox = await getSandbox(ctx);
        const path2 = normalizeRelPath(rawPath);
        const res = await runCommand(sandbox, { command: `mkdir -p ${path2}`, timeoutMs: 15e3 });
        if (res.exitCode !== 0) {
          return { result: JSON.stringify({ error: res.stderr || "mkdir failed" }), isError: true };
        }
        const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
        if (!index.dirs.includes(path2)) {
          index.dirs.push(path2);
          await saveWorkspaceIndex(ctx.env, index);
        }
        return { result: JSON.stringify({ ok: true, dir: path2 }) };
      }
      case "search_files": {
        const sandbox = await getSandbox(ctx);
        const query = String(args.query ?? args.pattern ?? "");
        if (!query) return { result: JSON.stringify({ query, matches: [] }) };
        const res = await runCommand(sandbox, {
          command: `grep -rn -i -I --exclude-dir=node_modules --exclude-dir=.git -e ${JSON.stringify(query)} . | head -n 40 || true`,
          timeoutMs: 3e4
        });
        const matches = res.stdout.split("\n").filter(Boolean).slice(0, 40).map((line) => {
          const sep = line.indexOf(":");
          const second = line.indexOf(":", sep + 1);
          if (sep < 0 || second < 0) return { line: line.slice(0, 180) };
          return {
            path: line.slice(0, sep),
            line: Number(line.slice(sep + 1, second)) || 0,
            snippet: line.slice(second + 1).slice(0, 180)
          };
        });
        return { result: JSON.stringify({ query, matches }) };
      }
      case "run_terminal": {
        const sandbox = await getSandbox(ctx);
        const command = String(args.command ?? args.cmd ?? "");
        if (!command.trim()) {
          return { result: JSON.stringify({ error: "Empty command" }), isError: true };
        }
        const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : void 0;
        const background = args.background === true;
        const res = await runCommand(sandbox, { command, timeoutMs, background });
        return {
          result: JSON.stringify({
            ok: res.exitCode === 0,
            exit_code: res.exitCode,
            stdout: res.stdout.slice(0, 3e4),
            stderr: res.stderr.slice(0, 1e4)
          }),
          isError: res.exitCode !== 0
        };
      }
      case "run_python": {
        const sandbox = await getSandbox(ctx);
        const code = String(args.code ?? "");
        if (!code.trim()) {
          return { result: JSON.stringify({ error: "Empty code" }), isError: true };
        }
        const res = await runPython(sandbox, {
          code,
          timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : void 0
        });
        return {
          result: JSON.stringify({
            ok: res.exitCode === 0,
            exit_code: res.exitCode,
            stdout: res.stdout.slice(0, 3e4),
            stderr: res.stderr.slice(0, 1e4)
          }),
          isError: res.exitCode !== 0
        };
      }
      case "web_fetch": {
        const url2 = String(args.url ?? "").trim();
        if (!/^https?:\/\//i.test(url2)) {
          return { result: JSON.stringify({ error: "Invalid HTTP/HTTPS URL" }), isError: true };
        }
        const res = await fetch(url2, { signal: AbortSignal.timeout(15e3) });
        const text = (await res.text()).slice(0, 32e3);
        return { result: JSON.stringify({ url: url2, status: res.status, content: text }) };
      }
      case "search": {
        const appUrl = (ctx.appUrl ?? "").trim().replace(/\/+$/, "");
        if (!appUrl) {
          return {
            result: JSON.stringify({
              query: String(args.query ?? ""),
              type: String(args.type ?? "web"),
              results: [],
              count: 0,
              message: "Search unavailable: this deployment did not send its public app URL with the job. Web research needs the app server reachable."
            })
          };
        }
        const query = String(args.query ?? "").trim();
        const type = String(args.type ?? "web");
        if (!query && type !== "reverse_image") {
          return { result: JSON.stringify({ error: "Query is required" }), isError: true };
        }
        const sp = new URLSearchParams({ q: query, type, limit: String(Math.min(Number(args.limit ?? 10) || 10, 50)) });
        if (args.page) sp.set("page", String(args.page));
        if (args.imageUrl) sp.set("image", String(args.imageUrl));
        if (args.domain) sp.set("domain", String(args.domain));
        if (args.region) sp.set("region", String(args.region));
        if (args.language) sp.set("language", String(args.language));
        if (args.sortBy) sp.set("sort_by", String(args.sortBy));
        if (args.safeSearch !== void 0) sp.set("safe_search", String(args.safeSearch));
        try {
          const res = await fetch(`${appUrl}/api/search?${sp.toString()}`, {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(3e4)
          });
          const bodyText = (await res.text()).slice(0, 6e4);
          if (!res.ok) {
            return {
              result: JSON.stringify({ query, type, results: [], count: 0, message: `Search engine returned ${res.status}: ${bodyText.slice(0, 160)}` })
            };
          }
          return { result: bodyText };
        } catch (err) {
          return {
            result: JSON.stringify({
              query,
              type,
              results: [],
              count: 0,
              message: `Search couldn't be reached just now (${err instanceof Error ? err.message : String(err)}). Try again in a moment.`
            })
          };
        }
      }
      case "datetime": {
        const now = /* @__PURE__ */ new Date();
        const tz = String(args.timezone ?? "UTC");
        try {
          const fmt = new Intl.DateTimeFormat("en-GB", {
            timeZone: tz,
            dateStyle: "full",
            timeStyle: "long"
          });
          return {
            result: JSON.stringify({
              iso: now.toISOString(),
              timezone: tz,
              readable: fmt.format(now),
              epoch_ms: now.getTime()
            })
          };
        } catch {
          return {
            result: JSON.stringify({
              iso: now.toISOString(),
              timezone: "UTC",
              readable: now.toUTCString(),
              epoch_ms: now.getTime(),
              note: `Unknown timezone "${tz}" \u2014 returned UTC.`
            })
          };
        }
      }
      case "manage_todo": {
        const action = String(args.action ?? "list");
        if (action === "create") {
          const id = `todo_${Math.random().toString(36).slice(2, 8)}`;
          ctx.todos.push({
            id,
            title: String(args.title ?? "Untitled task"),
            status: String(args.status ?? "pending")
          });
          return { result: JSON.stringify({ ok: true, id, todos: ctx.todos }) };
        }
        if (action === "update") {
          const id = String(args.id ?? "");
          const target = ctx.todos.find((t) => t.id === id);
          if (target) {
            if (typeof args.status === "string") target.status = args.status;
            if (typeof args.title === "string") target.title = args.title;
          }
          return { result: JSON.stringify({ ok: Boolean(target), todos: ctx.todos }) };
        }
        if (action === "clear") {
          ctx.todos.length = 0;
          return { result: JSON.stringify({ ok: true, todos: [] }) };
        }
        return { result: JSON.stringify({ todos: ctx.todos }) };
      }
      case "push_workspace": {
        const summary = typeof args.summary === "string" ? args.summary : void 0;
        const synced = await syncSandboxToMirror(ctx);
        const pushed = await pushToHuggingFaceSnapshot(ctx.env, ctx.workspaceId, {
          explicitRepo: ctx.hfRepo,
          jobId: ctx.jobId,
          summary
        });
        return {
          result: JSON.stringify({ ...pushed, sandboxSync: synced }),
          isError: !pushed.ok
        };
      }
      case "retrieve_workspace": {
        const restored = await restoreFromHuggingFaceIfNeeded(ctx.env, ctx.workspaceId, ctx.hfRepo);
        if (ctx.sandboxRef.sandbox) {
          await materializeMirrorIntoSandbox(ctx);
        }
        return { result: JSON.stringify(restored) };
      }
      default: {
        return {
          result: JSON.stringify({
            error: `Tool "${name}" is not supported inside Cloudflare background jobs.`
          }),
          isError: true
        };
      }
    }
  } catch (err) {
    return {
      result: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      isError: true
    };
  }
}
var WORKER_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "run_terminal",
      description: "Execute a terminal command in the job's E2B Linux sandbox (real shell: package installs, builds, git, dev servers, file ops). Long-lived processes (dev servers, watchers) should pass background=true.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run" },
          timeout_ms: { type: "number", description: "Optional timeout in milliseconds (default 120000)" },
          background: { type: "boolean", description: "Detach under nohup (log: /tmp/onyx-bg.log)" }
        },
        required: ["command"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "run_python",
      description: "Execute Python code inside the E2B sandbox.",
      parameters: {
        type: "object",
        properties: {
          code: { type: "string" },
          timeout_ms: { type: "number" }
        },
        required: ["code"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "list_folder",
      description: "List files in a folder of the E2B sandbox workspace (the SAME workspace the app's File System sidebar shows). Paths are RELATIVE to the workspace root /home/user. path '' or '.' lists the workspace root, where Onyx.md and skills/ live.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Folder path relative to /home/user. Empty string or '.' = the workspace root. Nested paths like 'skills/anthropic' work too."
          }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file from the E2B sandbox workspace (the SAME workspace the File System sidebar shows). Paths are RELATIVE to /home/user \u2014 the operating manual is 'Onyx.md', the skill index is 'skills/MASTER-INDEX.md'. Case-insensitive fallback: 'ONYX.md' resolves to 'Onyx.md'.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Required. File path relative to /home/user, e.g. 'Onyx.md', 'skills/MASTER-INDEX.md'. To see what exists, call list_folder with path '.'."
          }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write or overwrite a workspace file in the E2B sandbox. Paths are RELATIVE to the workspace root /home/user (e.g. 'reports/q3.md'). Directories are created automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Required. File path relative to /home/user, e.g. 'notes.md'." },
          content: { type: "string" }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Edit a snippet inside an existing workspace file (find-and-replace). Paths are RELATIVE to /home/user.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Required. File path relative to /home/user." },
          old_str: { type: "string" },
          new_str: { type: "string" }
        },
        required: ["path", "old_str", "new_str"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a workspace file. Paths are RELATIVE to /home/user.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Required. File path relative to /home/user." } },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "create_folder",
      description: "Create a folder (mkdir -p) in the workspace. Paths are RELATIVE to /home/user.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Required. Folder to create, relative to /home/user (e.g. 'reports')." } },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Grep across workspace files for a text query.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Fetch an HTTP/HTTPS URL cleanly.",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "manage_todo",
      description: "Create, update, list, or clear execution task items.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string" },
          id: { type: "string" },
          title: { type: "string" },
          status: { type: "string" }
        },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "push_workspace",
      description: "Persist the E2B sandbox workspace to the user's Hugging Face dataset snapshot.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "retrieve_workspace",
      description: "Restore the latest Hugging Face workspace snapshot into the job's E2B sandbox.",
      parameters: {
        type: "object",
        properties: {}
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search",
      description: "Unified external search \u2014 ONE tool for every search type. type=web: general web results (titles, URLs, descriptions). type=images: find pictures. type=videos: find videos. type=suggestions: autocomplete. ALWAYS use this for external research; pick the type that matches the ask (pictures need images, videos need videos \u2014 never substitute web results).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query (required except for reverse_image)." },
          type: {
            type: "string",
            enum: ["web", "images", "videos", "reverse_image", "suggestions"],
            description: "What to search: web (pages/information), images, videos, reverse_image (pages holding a picture \u2014 pass imageUrl), suggestions."
          },
          limit: { type: "number", description: "Max results (default 10, max 50)" },
          page: { type: "number", description: "Result page (default 1)" },
          imageUrl: { type: "string", description: "reverse_image only: a direct public link of the picture." },
          domain: { type: "string", description: "web only: site to search on (yandex.com default)." },
          region: { type: "number", description: "web/suggestions: Yandex region id (84 United States)." },
          language: { type: "string", description: "suggestions only: en (default) or tr." },
          sortBy: { type: "string", description: "web/videos: best_match (default) or newest_first." },
          safeSearch: { type: "boolean", description: "true filters adult content; false returns unfiltered results." }
        },
        required: ["type"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "datetime",
      description: "Get the current date and time (the model has no clock \u2014 use this whenever 'today', 'now', or relative dates matter). Pass a timezone for local time.",
      parameters: {
        type: "object",
        properties: {
          timezone: { type: "string", description: "IANA timezone (e.g. Asia/Kolkata, America/New_York). Default UTC." }
        }
      }
    }
  }
];

// cloudflare/job-processor.ts
var KILO_ANON_CHAT_URL = "https://ai-gateway.kilo.ai/api/v1/chat/completions";
var KILO_ANON_MODELS = [
  "kilo-auto/free",
  "nvidia/nemotron-3.5-super-vl:free",
  "scaledown/toolcall:free"
];
var MODEL_CALL_TIMEOUT_MS = 3e5;
var TOOL_EXECUTION_CAP_MS = 16 * 6e4;
var MODEL_LADDER_BUDGET_MS = 48e4;
async function callModel(submission, messages, note, onlyRung) {
  const models = [submission.provider.model, ...submission.provider.fallbackModels ?? []].filter(Boolean);
  const rungs = onlyRung ? [onlyRung] : [
    ...models.map((model) => ({
      url: submission.provider.chatUrl,
      key: submission.provider.apiKey?.trim() ?? "",
      model,
      anon: false
    })),
    ...KILO_ANON_MODELS.map((model) => ({ url: KILO_ANON_CHAT_URL, key: "", model, anon: true }))
  ];
  let lastError = "Model request failed";
  const ladderStartedAt = Date.now();
  for (const rung of rungs) {
    if (Date.now() - ladderStartedAt > MODEL_LADDER_BUDGET_MS) {
      throw new Error(
        `${lastError} (model ladder budget of ${MODEL_LADDER_BUDGET_MS / 1e3}s exhausted)`
      );
    }
    const headers = { "content-type": "application/json" };
    if (rung.key) headers.authorization = `Bearer ${rung.key}`;
    const body = {
      model: rung.model,
      messages,
      stream: false,
      temperature: submission.provider.temperature ?? 0.4
    };
    if (submission.toolsEnabled !== false) {
      body.tools = WORKER_TOOL_DEFINITIONS;
      body.tool_choice = "auto";
    }
    if (rung.anon) {
      await note?.(
        `Provider fallback: using the free anonymous Kilo gateway (${rung.model})`
      ).catch(() => {
      });
    }
    try {
      const res = await fetch(rung.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS)
      });
      if (res.ok) {
        return await res.json();
      }
      const text = await res.text().catch(() => "");
      lastError = `Provider returned ${res.status}: ${text.slice(0, 240)}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(lastError);
}
var STREAM_COALESCE_MS = 250;
var STREAM_COALESCE_MAX_EVENTS = 12;
var StreamEventCoalescer = class {
  constructor(env, job) {
    this.env = env;
    this.job = job;
    this.pending = [];
    this.timer = null;
    this.flushPromise = null;
    /** Did THIS round already forward anything to the client? A mid-stream
     * failure after emitted content must be followed by a round_retry
     * (client rewind) before any further rung output — otherwise the
     * partial attempt's text would duplicate in the bubble. */
    this.roundEmitted = false;
    this.roundEmittedThinking = false;
    this.roundEmittedText = false;
  }
  /** True once anything was forwarded for the current round. */
  get hasEmitted() {
    return this.roundEmitted;
  }
  /** Did the stream already forward THINKING for this round? (A completed
   * non-streaming fallback must not double-emit what already streamed.) */
  get emittedThinking() {
    return this.roundEmittedThinking;
  }
  /** Did the stream already forward TEXT for this round? */
  get emittedText() {
    return this.roundEmittedText;
  }
  /** New round: a failure after this point rewinds only the new round. */
  resetRound() {
    this.roundEmitted = false;
    this.roundEmittedThinking = false;
    this.roundEmittedText = false;
  }
  push(type, data) {
    this.roundEmitted = true;
    if (type === "thinking_delta") this.roundEmittedThinking = true;
    if (type === "text_delta") this.roundEmittedText = true;
    this.pending.push({ type, data });
    if (this.pending.length >= STREAM_COALESCE_MAX_EVENTS) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      void this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, STREAM_COALESCE_MS);
    }
  }
  /**
   * Boundary flush (before tool execution / at round end). MUST await any
   * in-flight window flush first — otherwise the tool events appended
   * right after this call could reach the Durable Object BEFORE the
   * deltas they chronologically follow, reordering the event log's seq
   * numbers (the timeline would show text below a tool that came after).
   */
  async flush() {
    if (this.flushPromise) {
      await this.flushPromise;
      if (this.pending.length === 0 && !this.timer) return;
    }
    const p = (async () => {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (this.pending.length > 0) {
        const batch = this.pending;
        this.pending = [];
        await appendJobEvents(this.env, this.job, batch);
      }
    })();
    this.flushPromise = p;
    try {
      await p;
    } finally {
      if (this.flushPromise === p) this.flushPromise = null;
    }
  }
};
async function* sseDataChunks(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const separator = /\r?\n\r?\n/;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match = buffer.match(separator);
      while (match && match.index !== void 0) {
        const raw = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const dataLines2 = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart());
        if (dataLines2.length > 0) yield dataLines2.join("\n");
        match = buffer.match(separator);
      }
    }
    const dataLines = buffer.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart());
    if (dataLines.length > 0) yield dataLines.join("\n");
  } finally {
    reader.releaseLock();
  }
}
async function streamOneRung(rung, submission, messages, round, coalescer) {
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream"
  };
  if (rung.key) headers.authorization = `Bearer ${rung.key}`;
  const body = {
    model: rung.model,
    messages,
    stream: true,
    temperature: submission.provider.temperature ?? 0.4
  };
  if (submission.toolsEnabled !== false) {
    body.tools = WORKER_TOOL_DEFINITIONS;
    body.tool_choice = "auto";
  }
  const res = await fetch(rung.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS)
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`Provider returned ${res.status}: ${text.slice(0, 240)}`);
  }
  if (res.headers.get("content-type")?.includes("application/json")) {
    const completion = await res.json();
    const choice = completion.choices?.[0]?.message;
    const gen2 = {
      content: choice?.content ?? "",
      reasoning: choice?.reasoning_content ?? choice?.reasoning ?? "",
      toolCalls: (choice?.tool_calls ?? []).map((tc, i) => ({
        index: i,
        id: tc.id || `tc_${round}_${i}`,
        name: tc.function.name,
        arguments: tc.function.arguments ?? ""
      })),
      emittedAny: false,
      finishReason: completion.choices?.[0]?.finish_reason ?? "stop"
    };
    if (gen2.reasoning) {
      coalescer.push("thinking_delta", { round, delta: gen2.reasoning });
      gen2.emittedAny = true;
    }
    if (gen2.content) {
      coalescer.push("text_delta", { round, text: gen2.content });
      gen2.emittedAny = true;
    }
    for (const tc of gen2.toolCalls) {
      coalescer.push("tool_call", { id: tc.id, name: tc.name, args: {}, round });
      gen2.emittedAny = true;
    }
    return gen2;
  }
  const gen = { content: "", reasoning: "", toolCalls: [], emittedAny: false, finishReason: null };
  const toolByIndex = /* @__PURE__ */ new Map();
  const seenToolIndexes = /* @__PURE__ */ new Set();
  let chunkCount = 0;
  for await (const data of sseDataChunks(res)) {
    if (data.trim() === "[DONE]") {
      gen.finishReason = gen.finishReason ?? "stop";
      break;
    }
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }
    if (parsed.error?.message) throw new Error(parsed.error.message);
    const choice0 = parsed.choices?.[0];
    if (choice0?.finish_reason) {
      gen.finishReason = choice0.finish_reason;
    }
    const delta = choice0?.delta;
    if (!delta) continue;
    chunkCount += 1;
    const reasoningChunk = delta.reasoning_content ?? delta.reasoning ?? "";
    if (reasoningChunk) {
      gen.reasoning += reasoningChunk;
      coalescer.push("thinking_delta", { round, delta: reasoningChunk });
      gen.emittedAny = true;
    }
    if (delta.content) {
      gen.content += delta.content;
      coalescer.push("text_delta", { round, text: delta.content });
      gen.emittedAny = true;
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = tc.index ?? 0;
      let acc = toolByIndex.get(idx);
      if (!acc) {
        acc = { index: idx, id: "", name: "", arguments: "" };
        toolByIndex.set(idx, acc);
      }
      if (tc.id) acc.id = tc.id;
      if (tc.function?.name && !acc.name.endsWith(tc.function.name)) {
        acc.name += tc.function.name;
      }
      if (tc.function?.arguments) acc.arguments += tc.function.arguments;
      if (!acc.id) acc.id = `tc_${round}_${idx}`;
      if (!seenToolIndexes.has(idx) && (tc.id || acc.name)) {
        seenToolIndexes.add(idx);
        coalescer.push("tool_call", { id: acc.id, name: acc.name, args: {}, round });
      }
      coalescer.push("tool_call_delta", {
        round,
        index: idx,
        id: acc.id || void 0,
        name: acc.name || void 0,
        arguments: tc.function?.arguments ?? ""
      });
      gen.emittedAny = true;
    }
  }
  if (chunkCount === 0) {
    throw new Error("Provider stream closed without any SSE data");
  }
  gen.toolCalls = [...toolByIndex.values()].filter((tc) => tc.id || tc.name);
  if (!gen.finishReason) {
    const err = new Error(
      `Provider stream ended without a finish signal (truncated mid-response after ${chunkCount} chunks)`
    );
    err.truncated = true;
    throw err;
  }
  if (gen.finishReason === "tool_calls" && gen.toolCalls.length === 0) {
    throw new Error("Provider signalled tool_calls but no complete tool call arrived (stream fragments lost)");
  }
  if (gen.finishReason === "tool_calls") {
    for (const tc of gen.toolCalls) {
      const raw = tc.arguments.trim();
      if (!raw) continue;
      try {
        JSON.parse(raw);
      } catch {
        const err = new Error(
          `Tool "${tc.name}" arguments arrived incomplete (unparsable JSON \u2014 stream fragments lost)`
        );
        err.truncated = true;
        throw err;
      }
    }
  }
  return gen;
}
async function callModelStreamed(submission, messages, round, coalescer, note) {
  const models = [submission.provider.model, ...submission.provider.fallbackModels ?? []].filter(Boolean);
  const rungs = [
    ...models.map((model) => ({
      url: submission.provider.chatUrl,
      key: submission.provider.apiKey?.trim() ?? "",
      model,
      anon: false
    })),
    ...KILO_ANON_MODELS.map((model) => ({ url: KILO_ANON_CHAT_URL, key: "", model, anon: true }))
  ];
  let lastError = "Model request failed";
  const ladderStartedAt = Date.now();
  for (const rung of rungs) {
    if (Date.now() - ladderStartedAt > MODEL_LADDER_BUDGET_MS) {
      throw new Error(
        `${lastError} (model ladder budget of ${MODEL_LADDER_BUDGET_MS / 1e3}s exhausted)`
      );
    }
    if (rung.anon) {
      await note?.(
        `Provider fallback: using the free anonymous Kilo gateway (${rung.model})`
      ).catch(() => {
      });
    }
    try {
      const gen = await streamOneRung(rung, submission, messages, round, coalescer);
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: gen.content || null,
              reasoning: gen.reasoning || void 0,
              reasoning_content: gen.reasoning || void 0,
              ...gen.toolCalls.length > 0 ? {
                tool_calls: gen.toolCalls.map((tc) => ({
                  id: tc.id || `tc_${round}_${tc.index}`,
                  type: "function",
                  function: { name: tc.name, arguments: tc.arguments }
                }))
              } : {}
            },
            finish_reason: gen.finishReason
          }
        ]
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const truncated = err instanceof Error && err.truncated === true;
      lastError = message;
      if (!coalescer.hasEmitted || truncated) {
        if (truncated && coalescer.hasEmitted) {
          coalescer.push("round_retry", { round, reason: message.slice(0, 200) });
          await coalescer.flush();
          coalescer.resetRound();
        }
        try {
          return await callModel(submission, messages, void 0, rung);
        } catch (err2) {
          lastError = err2 instanceof Error ? err2.message : String(err2);
        }
      } else {
        coalescer.push("round_retry", { round, reason: message.slice(0, 200) });
        await coalescer.flush();
        coalescer.resetRound();
      }
    }
  }
  throw new Error(lastError);
}
async function processQueueJobMessage(env, queueMsg, queueMessageId) {
  const lockOwner = `${queueMessageId}:${Date.now()}`;
  const trace = (stage, extra = {}) => appendJobEvents(env, { jobId: queueMsg.jobId }, [
    { type: "debug", data: { stage, action: queueMsg.action, msgId: queueMessageId, ...extra } }
  ]).catch(() => void 0);
  await trace("slice.entry");
  const acquired = await acquireJobLock(env, queueMsg.jobId, lockOwner);
  if (!acquired) {
    await trace("slice.lock.busy");
    return "retry";
  }
  await trace("slice.lock.acquired");
  try {
    let job = await getJobRecord(env, queueMsg.jobId);
    if (!job) {
      await trace("slice.record.missing");
      return "acked";
    }
    if (job.status === "COMPLETED" || job.status === "CANCELLED" || job.status === "FAILED") {
      await trace("slice.record.terminal", { status: job.status });
      return "acked";
    }
    if (await isCancellationRequested(env, job.jobId)) {
      job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
      await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
      return "acked";
    }
    const submission = await env.AGENT_STATE.get(
      jobPayloadKey(job.jobId),
      "json"
    );
    if (!submission) {
      await trace("slice.payload.missing");
      await transitionJobStatus(env, job, "FAILED", {
        error: "Missing job submission payload in Worker state",
        completedAt: Date.now()
      });
      return "acked";
    }
    await trace("slice.payload.loaded");
    const sliceStartedAt = Date.now();
    job = await transitionJobStatus(env, job, "STARTING", {
      attempt: queueMsg.attempt,
      startedAt: job.startedAt ?? sliceStartedAt
    });
    await trace("slice.starting", { status: job.status, round: job.currentRound });
    let checkpoint = queueMsg.action === "continue" ? await loadCheckpoint(env, job.jobId, queueMsg.checkpointId) : null;
    if (!checkpoint && job.checkpointId) {
      checkpoint = await loadCheckpoint(env, job.jobId, job.checkpointId);
    }
    await trace("slice.checkpoint.loaded", {
      checkpointId: checkpoint?.checkpointId ?? null,
      round: checkpoint?.round ?? null
    });
    if (!checkpoint) {
      const restored = await restoreFromHuggingFaceIfNeeded(
        env,
        job.workspaceId,
        submission.hfRepo
      );
      if (restored.restored && restored.snapshotId) {
        job.hfSnapshotBefore = restored.snapshotId;
        await saveJobRecord(env, job);
        await appendJobEvents(env, job, [
          {
            type: "hf_snapshot",
            data: {
              phase: "restored",
              snapshotId: restored.snapshotId,
              filesRestored: restored.filesRestored
            }
          }
        ]);
      }
      const initialMessages = [
        ...submission.systemPrompt ? [
          {
            role: "system",
            // BG-LANE TOOLSET ADDENDUM (2026-12-25 "no tools other than
            // file tools work" fix): the submission's system prompt is
            // the FULL app prompt — it advertises browser-hosted tools
            // (image generation, integrations, code preview…) this
            // headless lane cannot run, so the model called them and got
            // "not supported" errors. State exactly what THIS lane has.
            content: `${submission.systemPrompt}

TOOLSET NOTE (Cloudflare background run): in this background lane you have EXACTLY these tools: ${WORKER_TOOL_DEFINITIONS.map((t) => t.function.name).join(", ")}. Anything else the prompt above describes (image/video generation, OCR, integrations, code preview, browser sessions) is browser-only and unavailable here \u2014 never call those; say plainly what you used instead. File, terminal, Python and web operations run in the job's E2B Linux sandbox or through the app server.`
          }
        ] : [],
        ...submission.history.map((h) => ({ role: h.role, content: h.content })),
        { role: "user", content: submission.userMessage }
      ];
      checkpoint = {
        checkpointId: `ckpt_init_${job.jobId}`,
        seq: 0,
        jobId: job.jobId,
        round: 0,
        messages: initialMessages,
        completedToolIds: [],
        toolRecords: [],
        modifiedFiles: [],
        deletedFiles: [],
        assistantContent: "",
        thinking: "",
        todos: [],
        hfSnapshotId: restored.snapshotId ?? null,
        updatedAt: Date.now()
      };
    }
    job = await transitionJobStatus(env, job, "RUNNING");
    const sandboxRef = { sandboxId: checkpoint.e2bSandboxId ?? null, sandbox: null };
    const completedToolSet = new Set(checkpoint.completedToolIds);
    const modifiedFileSet = new Set(checkpoint.modifiedFiles);
    const toolRecords = [...checkpoint.toolRecords];
    const todos = [...checkpoint.todos];
    const messages = [...checkpoint.messages];
    let round = checkpoint.round;
    let roundsInSlice = 0;
    let assistantContent = checkpoint.assistantContent;
    let thinking = checkpoint.thinking;
    const maxRounds = job.maxRounds || submission.maxRounds || 24;
    const coalescer = new StreamEventCoalescer(env, job);
    try {
      const priorEvents = await getJobEvents(env, job.jobId, 0);
      const dispatched = /* @__PURE__ */ new Map();
      const settled = /* @__PURE__ */ new Set();
      for (const ev of priorEvents) {
        if (ev.type === "tool_call" && ev.data?.id) {
          dispatched.set(String(ev.data.id), { name: String(ev.data.name ?? "tool") });
        } else if (ev.type === "tool_result" && ev.data?.id) {
          settled.add(String(ev.data.id));
        }
      }
      for (const [interruptedId, info] of dispatched) {
        if (settled.has(interruptedId) || completedToolSet.has(interruptedId)) continue;
        if (toolRecords.some((t) => t.id === interruptedId)) continue;
        const interruptedResult = JSON.stringify({
          error: "This tool call was dispatched but interrupted before a result was recorded (execution recovered from its checkpoint). The operation may or may not have completed \u2014 VERIFY the outcome (inspect the file/sandbox) before attempting it again."
        });
        completedToolSet.add(interruptedId);
        toolRecords.push({
          id: interruptedId,
          name: info.name,
          args: {},
          result: interruptedResult,
          status: "interrupted"
        });
        const hasMatchingAssistantCall = messages.some(
          (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => tc?.id === interruptedId)
        );
        if (!hasMatchingAssistantCall) {
          messages.push({
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: interruptedId,
                type: "function",
                function: { name: info.name, arguments: "{}" }
              }
            ]
          });
        }
        messages.push({
          role: "tool",
          tool_call_id: interruptedId,
          name: info.name,
          content: interruptedResult
        });
        await appendJobEvents(env, job, [
          {
            type: "tool_result",
            data: { id: interruptedId, name: info.name, result: interruptedResult, status: "interrupted", round }
          }
        ]);
      }
    } catch {
    }
    while (round < maxRounds) {
      if (await isCancellationRequested(env, job.jobId)) {
        job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
        await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
        return "acked";
      }
      if (!await acquireJobLock(env, queueMsg.jobId, lockOwner)) {
        await trace("slice.lock.lost");
        return "acked";
      }
      if (roundsInSlice > 0 && shouldContinueInNextSlice({ sliceStartedAt, roundsInSlice })) {
        await checkpointAndEnqueueContinuation(env, job, {
          round,
          messages,
          completedToolIds: Array.from(completedToolSet),
          toolRecords,
          modifiedFiles: Array.from(modifiedFileSet),
          deletedFiles: [],
          assistantContent,
          thinking,
          todos,
          hfSnapshotId: job.hfSnapshotAfter ?? job.hfSnapshotBefore,
          e2bSandboxId: sandboxRef.sandboxId
        });
        return "acked";
      }
      round += 1;
      roundsInSlice += 1;
      const jobForEvents = job;
      coalescer.resetRound();
      await appendJobEvents(env, jobForEvents, [{ type: "round.started", data: { round } }]);
      const completion = await callModelStreamed(submission, messages, round, coalescer, async (message) => {
        await appendJobEvents(env, jobForEvents, [
          { type: "provider.fallback", data: { message } }
        ]);
      });
      await coalescer.flush();
      const streamedChoice = completion.choices?.[0];
      const choice = streamedChoice?.message;
      if (!choice) {
        throw new Error(completion.error?.message || "Model returned no choices");
      }
      const finishReason = streamedChoice?.finish_reason ?? null;
      if (finishReason === "tool_calls" && (choice.tool_calls ?? []).length === 0) {
        throw new Error("Model response signalled tool_calls but carried no tool calls");
      }
      const roundThinking = choice.reasoning_content ?? choice.reasoning ?? "";
      if (roundThinking && !coalescer.emittedThinking) {
        thinking = thinking ? `${thinking}

${roundThinking}` : roundThinking;
        await appendJobEvents(env, job, [
          { type: "thinking_delta", data: { round, delta: roundThinking } }
        ]);
      } else if (roundThinking) {
        thinking = thinking ? `${thinking}

${roundThinking}` : roundThinking;
      }
      const toolCalls = choice.tool_calls ?? [];
      if (choice.content && !coalescer.emittedText) {
        assistantContent = choice.content;
        await appendJobEvents(env, job, [
          { type: "text_delta", data: { round, text: choice.content } }
        ]);
      } else if (choice.content) {
        assistantContent = choice.content;
      }
      messages.push({
        role: "assistant",
        content: choice.content ?? null,
        ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {}
      });
      if (toolCalls.length === 0) {
        let finalSnapshotId = job.hfSnapshotAfter;
        if (modifiedFileSet.size > 0) {
          const pushed = await pushToHuggingFaceSnapshot(env, job.workspaceId, {
            explicitRepo: submission.hfRepo,
            jobId: job.jobId,
            summary: job.objective || "Cloudflare background task output"
          });
          if (pushed.ok && pushed.snapshotId) {
            finalSnapshotId = pushed.snapshotId;
            await appendJobEvents(env, job, [
              {
                type: "hf_snapshot",
                data: {
                  phase: "committed",
                  snapshotId: pushed.snapshotId,
                  filesCommitted: pushed.filesCommitted
                }
              }
            ]);
          }
        }
        const finalCkptId = `ckpt_${job.jobId}_final`;
        await saveCheckpoint(env, {
          checkpointId: finalCkptId,
          seq: job.checkpointSeq + 1,
          jobId: job.jobId,
          round,
          messages,
          completedToolIds: Array.from(completedToolSet),
          toolRecords,
          modifiedFiles: Array.from(modifiedFileSet),
          deletedFiles: [],
          assistantContent,
          thinking,
          todos,
          hfSnapshotId: finalSnapshotId,
          e2bSandboxId: sandboxRef.sandboxId,
          updatedAt: Date.now()
        });
        const completedJob = {
          ...job,
          status: "COMPLETED",
          currentRound: round,
          checkpointId: finalCkptId,
          checkpointSeq: job.checkpointSeq + 1,
          hfSnapshotAfter: finalSnapshotId,
          e2bSandboxId: sandboxRef.sandboxId,
          completedAt: Date.now(),
          updatedAt: Date.now(),
          result: {
            content: assistantContent,
            thinking,
            toolCalls: toolRecords,
            todos,
            modifiedFiles: Array.from(modifiedFileSet),
            hfSnapshotId: finalSnapshotId
          }
        };
        await saveJobRecord(env, completedJob);
        await appendJobEvents(env, completedJob, [
          {
            type: "done",
            data: {
              status: "COMPLETED",
              content: assistantContent,
              thinking,
              toolCalls: toolRecords,
              todos,
              modifiedFiles: Array.from(modifiedFileSet),
              hfSnapshotId: finalSnapshotId
            }
          }
        ]);
        return "acked";
      }
      for (const tc of toolCalls) {
        if (await isCancellationRequested(env, job.jobId)) {
          job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
          await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
          return "acked";
        }
        const toolCallId = tc.id || `tc_${round}_${toolCalls.indexOf(tc)}`;
        if (completedToolSet.has(toolCallId)) {
          const prior = toolRecords.find((t) => t.id === toolCallId);
          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            name: tc.function.name,
            content: prior?.result ?? JSON.stringify({ skipped: "Already completed in prior checkpoint" })
          });
          continue;
        }
        const knownToolNames = new Set(WORKER_TOOL_DEFINITIONS.map((d) => d.function.name));
        let dispatchName = tc.function.name;
        if (!knownToolNames.has(dispatchName)) {
          const knownPrefix = WORKER_TOOL_DEFINITIONS.map((d) => d.function.name).filter((n) => dispatchName.startsWith(n)).sort((a, b) => b.length - a.length)[0];
          if (knownPrefix) {
            await appendJobEvents(env, job, [
              {
                type: "tool.progress",
                data: {
                  id: toolCallId,
                  name: dispatchName,
                  note: `normalized tool name "${dispatchName}" \u2192 "${knownPrefix}"`
                }
              }
            ]);
            dispatchName = knownPrefix;
          }
        }
        let parsedArgs = {};
        let argsError = null;
        if (tc.function.arguments && tc.function.arguments.trim()) {
          try {
            const parsed = JSON.parse(tc.function.arguments);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedArgs = parsed;
            } else {
              argsError = `Tool arguments must be a JSON object (got ${typeof parsed})`;
            }
          } catch {
            argsError = "Tool arguments were not valid JSON";
          }
        }
        await appendJobEvents(env, job, [
          {
            type: "tool_call",
            data: { id: toolCallId, name: dispatchName, args: parsedArgs, round }
          }
        ]);
        if (argsError) {
          const errResult = JSON.stringify({ error: argsError, receivedArguments: tc.function.arguments?.slice(0, 200) ?? "" });
          completedToolSet.add(toolCallId);
          toolRecords.push({
            id: toolCallId,
            name: dispatchName,
            args: { raw: tc.function.arguments ?? "" },
            result: errResult,
            status: "error"
          });
          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            name: dispatchName,
            content: errResult
          });
          await appendJobEvents(env, job, [
            { type: "tool_result", data: { id: toolCallId, name: dispatchName, result: errResult, status: "error", round } }
          ]);
          continue;
        }
        const toolStartedAt = Date.now();
        const toolHeartbeat = setInterval(() => {
          void appendJobEvents(env, jobForEvents, [
            {
              type: "tool.progress",
              data: {
                id: toolCallId,
                name: dispatchName,
                elapsedMs: Date.now() - toolStartedAt
              }
            }
          ]).catch(() => void 0);
        }, 6e4);
        let executed;
        try {
          executed = await Promise.race([
            // The cap may settle the race first while the real tool is
            // still hung — swallow its (late) rejection so it can never
            // crash the isolate as an unhandled promise rejection.
            executeWorkerTool(dispatchName, parsedArgs, {
              env,
              workspaceId: job.workspaceId,
              jobId: job.jobId,
              hfRepo: submission.hfRepo,
              todos,
              modifiedFiles: modifiedFileSet,
              sandboxRef,
              e2bApiKey: submission.e2bApiKey,
              appUrl: submission.appUrl
            }).catch((err) => ({
              result: JSON.stringify({
                error: `Tool "${dispatchName}" crashed: ${err instanceof Error ? err.message : String(err)}`
              }),
              isError: true
            })),
            new Promise(
              (resolve) => setTimeout(
                () => resolve({
                  result: JSON.stringify({
                    error: `Tool "${dispatchName}" exceeded its hard execution cap (${TOOL_EXECUTION_CAP_MS / 6e4} min) and was aborted. The operation may or may not have completed \u2014 verify the outcome before repeating it.`
                  }),
                  isError: true
                }),
                TOOL_EXECUTION_CAP_MS
              )
            )
          ]);
        } finally {
          clearInterval(toolHeartbeat);
        }
        completedToolSet.add(toolCallId);
        toolRecords.push({
          id: toolCallId,
          name: dispatchName,
          args: parsedArgs,
          result: executed.result,
          status: executed.isError ? "error" : "completed"
        });
        await appendJobEvents(env, job, [
          {
            type: "tool_result",
            data: {
              id: toolCallId,
              name: dispatchName,
              result: executed.result,
              status: executed.isError ? "error" : "completed",
              round
            }
          }
        ]);
        messages.push({
          role: "tool",
          tool_call_id: toolCallId,
          name: dispatchName,
          content: executed.result
        });
      }
    }
    await checkpointAndEnqueueContinuation(env, job, {
      round,
      messages,
      completedToolIds: Array.from(completedToolSet),
      toolRecords,
      modifiedFiles: Array.from(modifiedFileSet),
      deletedFiles: [],
      assistantContent,
      thinking,
      todos,
      hfSnapshotId: job.hfSnapshotAfter ?? job.hfSnapshotBefore,
      e2bSandboxId: sandboxRef.sandboxId
    });
    return "acked";
  } finally {
    await releaseJobLock(env, queueMsg.jobId, lockOwner);
  }
}

// cloudflare/queue-consumer.ts
init_job_manager();
var MAX_QUEUE_RETRIES = 4;
async function handleQueueBatch(batch, env, _ctx) {
  for (const msg of batch.messages) {
    const body = msg.body;
    if (!body?.jobId) {
      msg.ack();
      continue;
    }
    await appendJobEvents(env, { jobId: body.jobId }, [
      {
        type: "debug",
        data: {
          stage: "consumer.received",
          action: body.action ?? "start",
          msgId: msg.id,
          attempts: msg.attempts ?? 0,
          checkpointId: body.checkpointId ?? null
        }
      }
    ]).catch(() => void 0);
    try {
      const alreadyDone = await hasProcessedQueueMessage(env, body.jobId, msg.id);
      if (alreadyDone) {
        msg.ack();
        continue;
      }
      const outcome = await processQueueJobMessage(env, body, msg.id);
      if (outcome === "acked") {
        await markProcessedQueueMessage(env, body.jobId, msg.id);
        msg.ack();
      } else {
        msg.retry({ delaySeconds: Math.min(30, Math.pow(2, msg.attempts)) });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const job = await getJobRecord(env, body.jobId).catch(() => null);
      if (msg.attempts >= MAX_QUEUE_RETRIES) {
        if (job) {
          const failedJob = await transitionJobStatus(env, job, "FAILED", {
            error: `Job exhausted ${MAX_QUEUE_RETRIES} retries: ${message}`,
            completedAt: Date.now()
          });
          await appendJobEvents(env, failedJob, [
            { type: "error", data: { message } },
            { type: "done", data: { status: "FAILED", error: message } }
          ]);
        }
        if (env.AGENT_DLQ) {
          await env.AGENT_DLQ.send({ ...body, attempt: msg.attempts }).catch(() => {
          });
        }
        await markProcessedQueueMessage(env, body.jobId, msg.id).catch(() => {
        });
        msg.ack();
      } else {
        if (job) {
          await transitionJobStatus(env, job, "RETRYING", {
            error: message,
            attempt: msg.attempts + 1
          }).catch(() => {
          });
          await appendJobEvents(env, job, [
            {
              type: "job.retry",
              data: {
                attempt: msg.attempts,
                maxAttempts: MAX_QUEUE_RETRIES,
                error: message.slice(0, 300)
              }
            }
          ]).catch(() => {
          });
        }
        msg.retry({ delaySeconds: Math.min(60, Math.pow(2, msg.attempts + 1)) });
      }
    }
  }
}

// cloudflare/worker.ts
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}
function isTerminalJobRecord(job) {
  return job?.status === "COMPLETED" || job?.status === "FAILED" || job?.status === "CANCELLED";
}
var worker = {
  async fetch(request, env, ctx) {
    const url2 = new URL(request.url);
    const path2 = url2.pathname;
    if (path2 === "/health" && request.method === "GET") {
      let kvConnected = false;
      try {
        await env.AGENT_STATE.list({ limit: 1 });
        kvConnected = Boolean(env.AGENT_STATE);
      } catch {
        kvConnected = false;
      }
      const queueConnected = Boolean(env.AGENT_QUEUE);
      return json({
        ok: kvConnected && queueConnected,
        success: kvConnected && queueConnected,
        service: "onyx-agent",
        status: kvConnected && queueConnected ? "healthy" : "degraded",
        queue: queueConnected ? "connected" : "disconnected",
        kv: kvConnected ? "connected" : "disconnected",
        bindings: {
          kv: kvConnected,
          queue: queueConnected,
          hfConfigured: Boolean(env.HF_TOKEN?.trim()),
          e2bConfigured: Boolean(env.E2B_API_KEY?.trim())
        },
        version: env.ONYX_VERSION || "1.0.0",
        buildId: env.ONYX_BUILD_ID || "dev",
        workerName: env.WORKER_NAME || "onyx-agent"
      });
    }
    const authed = await verifyWorkerAuth(request, env);
    if (!authed) {
      return json({ error: "Unauthorized" }, 401);
    }
    try {
      if (path2 === "/jobs/submit" && request.method === "POST") {
        const submission = await request.json();
        if (!submission?.jobId || !submission?.userId || !submission?.workspaceId) {
          return json({ error: "Missing jobId, userId, or workspaceId" }, 400);
        }
        const now = Date.now();
        const initial = {
          jobId: submission.jobId,
          userId: submission.userId,
          deploymentId: submission.deploymentId || "",
          conversationId: submission.conversationId || "",
          workspaceId: submission.workspaceId,
          objective: (submission.userMessage || "").slice(0, 240),
          status: "CREATED",
          attempt: 1,
          maxRounds: submission.maxRounds ?? 24,
          currentRound: 0,
          checkpointId: "",
          checkpointSeq: 0,
          lastEventSeq: 0,
          hfSnapshotBefore: null,
          hfSnapshotAfter: null,
          error: null,
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          completedAt: null,
          lastProgressAt: now
        };
        await env.AGENT_STATE.put(jobPayloadKey(submission.jobId), JSON.stringify(submission), {
          expirationTtl: 60 * 60 * 24 * 14
        });
        await saveJobRecord(env, initial);
        const queued = await transitionJobStatus(env, initial, "QUEUED");
        ctx.waitUntil(
          processQueueJobMessage(
            env,
            { jobId: submission.jobId, action: "start", attempt: 1 },
            `inline:${submission.jobId}:${Date.now()}`
          ).catch(async (err) => {
            const message = err instanceof Error ? err.message : String(err);
            const record = await getJobRecord(env, submission.jobId).catch(() => null);
            if (record && !["COMPLETED", "FAILED", "CANCELLED"].includes(record.status)) {
              const failed = await transitionJobStatus(env, record, "FAILED", {
                error: message,
                completedAt: Date.now()
              }).catch(() => null);
              if (failed) {
                const { appendJobEvents: appendJobEvents2 } = await Promise.resolve().then(() => (init_job_manager(), job_manager_exports));
                await appendJobEvents2(env, failed, [
                  { type: "error", data: { message } },
                  { type: "done", data: { status: "FAILED", error: message } }
                ]).catch(() => {
                });
              }
            }
          })
        );
        return json({
          accepted: true,
          jobId: queued.jobId,
          status: "queued",
          job: queued
        });
      }
      if (path2 === "/jobs/status" && request.method === "GET") {
        const jobId = url2.searchParams.get("jobId") || "";
        const job = await getJobRecord(env, jobId);
        if (!job) return json({ error: "Job not found" }, 404);
        const checkpoint = await loadCheckpoint(env, jobId, job.checkpointId);
        return json({ job, checkpoint });
      }
      if (path2 === "/jobs/stream" && request.method === "GET") {
        const jobId = url2.searchParams.get("jobId") || "";
        const after = Number(url2.searchParams.get("after") ?? "0") || 0;
        try {
          const sse = await streamJobEvents(env, jobId, after);
          return new Response(sse.body, {
            status: 200,
            headers: {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              "x-accel-buffering": "no"
            }
          });
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 502);
        }
      }
      if (path2 === "/jobs/events" && request.method === "GET") {
        const jobId = url2.searchParams.get("jobId") || "";
        const after = Number(url2.searchParams.get("after") ?? "0") || 0;
        const wait2 = url2.searchParams.get("wait") === "1";
        const timeoutMs = Math.min(
          Math.max(Number(url2.searchParams.get("timeoutMs") ?? "20000") || 2e4, 1e3),
          25e3
        );
        const read = () => Promise.all([getJobRecord(env, jobId), getJobEvents(env, jobId, after)]);
        let [job, events] = await read();
        if (!job) return json({ error: "Job not found" }, 404);
        if (wait2) {
          const deadline = Date.now() + timeoutMs;
          while (events.length === 0 && !isTerminalJobRecord(job) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 150));
            [job, events] = await read();
          }
          return json({ job, events, longPoll: true });
        }
        return json({ job, events });
      }
      if (path2 === "/jobs/cancel" && request.method === "POST") {
        const body = await request.json();
        const jobId = body.jobId || "";
        await requestCancellation(env, jobId);
        const job = await getJobRecord(env, jobId);
        if (job && (job.status === "CREATED" || job.status === "QUEUED" || job.status === "PAUSED")) {
          const cancelled = await transitionJobStatus(env, job, "CANCELLED", {
            completedAt: Date.now()
          });
          return json({ ok: true, job: cancelled });
        }
        return json({ ok: true, status: "cancel_requested", job });
      }
      if (path2 === "/jobs/resume" && request.method === "POST") {
        const body = await request.json();
        const jobId = body.jobId || "";
        const job = await getJobRecord(env, jobId);
        if (!job) return json({ error: "Job not found" }, 404);
        if (job.status === "COMPLETED" || job.status === "CANCELLED") {
          return json({ error: `Job already ${job.status}` }, 409);
        }
        const queued = await transitionJobStatus(env, job, "QUEUED", {
          attempt: job.attempt + 1,
          error: null
        });
        await env.AGENT_QUEUE.send({
          jobId: queued.jobId,
          action: queued.checkpointId ? "continue" : "start",
          checkpointId: queued.checkpointId || void 0,
          attempt: queued.attempt
        });
        return json({ accepted: true, jobId: queued.jobId, status: "queued", job: queued });
      }
      if (path2 === "/workspace/tree" && request.method === "GET") {
        const workspaceId = url2.searchParams.get("workspaceId") || "";
        if (!workspaceId) return json({ error: "workspaceId required" }, 400);
        const index = await getWorkspaceIndex(env, workspaceId);
        return json({ workspaceId, files: Object.values(index.files), dirs: index.dirs });
      }
      if (path2 === "/workspace/files" && request.method === "GET") {
        const workspaceId = url2.searchParams.get("workspaceId") || "";
        const rel = normalizeRelPath(url2.searchParams.get("path") || "");
        const content = await readWorkspaceFile(env, workspaceId, rel);
        if (content === null) return json({ error: "File not found" }, 404);
        return json({ workspaceId, path: rel, content });
      }
      if (path2 === "/workspace/files" && request.method === "POST") {
        const body = await request.json();
        if (!body.workspaceId || !body.path) {
          return json({ error: "workspaceId and path are required" }, 400);
        }
        const written = await writeWorkspaceFile(
          env,
          body.workspaceId,
          body.path,
          body.content ?? ""
        );
        return json({ ok: true, ...written });
      }
      if (path2 === "/workspace/files" && request.method === "DELETE") {
        const body = await request.json();
        if (!body.workspaceId || !body.path) {
          return json({ error: "workspaceId and path are required" }, 400);
        }
        await deleteWorkspaceFile(env, body.workspaceId, body.path);
        return json({ ok: true });
      }
      if (path2 === "/workspace/sync" && request.method === "POST") {
        const body = await request.json();
        if (!body.workspaceId) return json({ error: "workspaceId is required" }, 400);
        if (body.action === "restore") {
          const restored = await restoreFromHuggingFaceIfNeeded(
            env,
            body.workspaceId,
            body.hfRepo
          );
          return json(restored);
        }
        const pushed = await pushToHuggingFaceSnapshot(env, body.workspaceId, {
          explicitRepo: body.hfRepo,
          summary: body.summary
        });
        return json(pushed, pushed.ok ? 200 : 502);
      }
      return json({ error: "Not found" }, 404);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), env);
      return json({ error: msg }, 500);
    }
  },
  async queue(batch, env, ctx) {
    await handleQueueBatch(batch, env, ctx);
  }
};
var worker_default = worker;
export {
  AgentJobState,
  worker_default as default
};
/*! Bundled license information:

platform/platform.js:
  (*!
   * Platform.js v1.3.6
   * Copyright 2014-2020 Benjamin Tan
   * Copyright 2011-2013 John-David Dalton
   * Available under MIT license
   *)
*/
