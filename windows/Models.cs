using System.Net.Http;
using System.Security.Cryptography;

namespace PhotosJpeg;

/// <summary>
/// The neural-network files behind the masks and face grouping. A full build carries them in
/// web\vendor\ml; a "lite" build (build.ps1 -Lite) leaves them out and each is fetched the first time
/// a feature needs it — from this app's own repository, checked against the size and SHA-256 written
/// here, into the data folder. Nothing else is ever downloaded through this.
/// </summary>
static class Models
{
    /// name → (size in bytes, SHA-256)
    static readonly Dictionary<string, (long Size, string Sha)> Known = new(StringComparer.OrdinalIgnoreCase)
    {
        ["u2netp.onnx"] = (4574861, "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8"),
        ["efficientvit-seg-b1-ade20k.onnx"] = (19312501, "d6013483203730a1b12c700013bd440231d6778064ffdb63b0582785e40e89a5"),
        ["face_detection_yunet_2023mar.onnx"] = (232589, "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
        ["face_recognition_sface_2021dec.onnx"] = (38696353, "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
        ["realesr-general-x4v3.onnx"] = (4866396, "924ebad6532777303582d4ce7811849b88869231a3ae7093e0f21200249df8d5"),
        // AI noise reduction and the graphics-card runtime (the files of Extra, below)
        ["nafnet-sidd-width32-h.onnx"] = (58834928, "16bd968f41c22d8de75b9f1221a193ee38be1f891a80d6ae9d3cde12e20b4fd7"),
        ["migan.onnx"] = (29546882, "593eba0b7e04730f1b61c0a3cbca68d97d8d6a7ff5c6a44a7b9d7fcd880fc5ae"),
        ["lama_fp32.onnx"] = (208044816, "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6"),
        ["depth-anything-v2-small-fp16.onnx"] = (49642442, "2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04"),
        ["realesrgan-x4plus.onnx"] = (67051618, "4ed6a45a8185bde6c8d7c7790a6e80e3c5b9f608946f634021068dd0fd0473c8"),
        ["ort.webgpu.min.mjs"] = (70742, "329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379"),
        ["ort-wasm-simd-threaded.asyncify.mjs"] = (53457, "59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302"),
        ["ort-wasm-simd-threaded.asyncify.wasm"] = (28747738, "ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec"),
    };

    /// Files that no build carries, full or lite: they are large and only some people want them, so they are
    /// always downloaded on first use — from the repository's "models" folder, which is not part of the app.
    static readonly HashSet<string> Extra = new(StringComparer.OrdinalIgnoreCase)
    {
        "nafnet-sidd-width32-h.onnx", "migan.onnx", "lama_fp32.onnx", "depth-anything-v2-small-fp16.onnx", "realesrgan-x4plus.onnx", "ort.webgpu.min.mjs", "ort-wasm-simd-threaded.asyncify.mjs", "ort-wasm-simd-threaded.asyncify.wasm",
    };

    /// Of those, the ones kept as files of the "models-1" release on GitHub rather than in the repository's folder
    /// (a file in a repository may not be larger than 100 MB, and every file there makes each copy of it larger).
    static readonly HashSet<string> Released = new(StringComparer.OrdinalIgnoreCase) { "lama_fp32.onnx", "depth-anything-v2-small-fp16.onnx" };

    const string DefaultBase = "https://raw.githubusercontent.com/jswyhart/photos.jpeg/main/src/vendor/ml/";
    const string ExtraBase = "https://raw.githubusercontent.com/jswyhart/photos.jpeg/main/models/";
    const string ReleasedBase = "https://github.com/jswyhart/photos.jpeg/releases/download/models-1/";

    /// Where models come from; PJ_MODEL_URL replaces it (https, or this PC itself — which is how it is tested).
    static string BaseUrl(string name) => Environment.GetEnvironmentVariable("PJ_MODEL_URL") is { Length: > 0 } u ? (u.EndsWith('/') ? u : u + "/") : Released.Contains(name) ? ReleasedBase : Extra.Contains(name) ? ExtraBase : DefaultBase;

    public static string Dir => Path.Combine(Storage.Root, "models");

    static readonly HttpClient http = new() { Timeout = TimeSpan.FromMinutes(10) };
    static readonly SemaphoreSlim gate = new(1, 1);

    /// The downloaded copy of a model, or null when there is none, when the name is not one of ours, or when
    /// the copy is not the file this version expects (an older model, a damaged file): that one counts as
    /// missing, and the next download puts the right one in its place.
    public static string? Find(string name)
    {
        if (!Known.ContainsKey(name)) return null;
        var p = Path.Combine(Dir, name);
        return File.Exists(p) && Valid(name, p) ? p : null;
    }

    static readonly Dictionary<string, bool> valid = new(StringComparer.OrdinalIgnoreCase);
    /// Is the downloaded file the one in the table? Its size is looked at each session; its SHA-256 is worked out
    /// once and remembered in a small file next to it (name + ".sha"), so a 60 MB model is not read again every time.
    static bool Valid(string name, string path)
    {
        lock (valid)
        {
            if (valid.TryGetValue(name, out var known)) return known;
            var want = Known[name];
            var ok = false;
            try
            {
                if (new FileInfo(path).Length == want.Size)
                {
                    var mark = path + ".sha";
                    if (File.Exists(mark) && File.ReadAllText(mark).Trim() == want.Sha) ok = true;
                    else
                    {
                        string sha;
                        using (var fs = File.OpenRead(path)) sha = Convert.ToHexString(SHA256.HashData(fs)).ToLowerInvariant();
                        ok = sha == want.Sha;
                        if (ok) File.WriteAllText(mark, want.Sha);
                    }
                }
            }
            catch { ok = false; }
            if (!ok) Log.Info($"model {name}: the downloaded copy is not the one this version uses; it will be downloaded again");
            return valid[name] = ok;
        }
    }

    static bool swept;
    /// Files in the models folder that no longer belong to any model of this version (an older model under another name) are removed.
    static void Sweep()
    {
        if (swept) return;
        swept = true;
        try
        {
            if (!Directory.Exists(Dir)) return;
            foreach (var f in Directory.GetFiles(Dir))
            {
                var n = Path.GetFileName(f);
                var of = n.EndsWith(".sha", StringComparison.OrdinalIgnoreCase) ? n[..^4] : n.EndsWith(".part", StringComparison.OrdinalIgnoreCase) ? n[..^5] : n;
                if (!Known.ContainsKey(of)) { File.Delete(f); Log.Info($"model file no longer used, removed: {n}"); }
            }
        }
        catch { /* next time */ }
    }

    /// Which models there are, how large, and whether this installation has each (in the build or downloaded).
    public static object Status()
    {
        Sweep();
        return Known.Select(k =>
        {
            var have = File.Exists(Path.Combine(ResourceServer.WebRoot, "vendor", "ml", k.Key)) || Find(k.Key) != null;
            // stale: a copy is there, but it is an older (or damaged) one — the download replaces it
            return new { name = k.Key, size = k.Value.Size, extra = Extra.Contains(k.Key), have, stale = !have && File.Exists(Path.Combine(Dir, k.Key)) };
        }).ToArray();
    }

    /// Download one model, check it, and put it in the data folder. progress: 0…1.
    public static async Task<object> Fetch(string name, Action<double> progress)
    {
        if (!Known.TryGetValue(name, out var want)) throw new IOException("That is not a model of this app");
        await gate.WaitAsync();
        try
        {
            if (Find(name) != null) return new { name, ok = true, already = true };
            var url = BaseUrl(name) + name;
            if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || !(u.Scheme == Uri.UriSchemeHttps || (u.Scheme == Uri.UriSchemeHttp && u.IsLoopback)))
                throw new IOException("Models are only downloaded over https");
            Directory.CreateDirectory(Dir);
            var tmp = Path.Combine(Dir, name + ".part");
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, u);
                req.Headers.UserAgent.ParseAdd("photos.jpeg");
                using var res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
                if (!res.IsSuccessStatusCode) throw new IOException($"The download failed ({(int)res.StatusCode}) — is this PC online?");
                using (var src = await res.Content.ReadAsStreamAsync())
                using (var dst = File.Create(tmp))
                {
                    var buf = new byte[1 << 16]; long got = 0; int n; var last = 0.0;
                    while ((n = await src.ReadAsync(buf)) > 0)
                    {
                        got += n;
                        if (got > want.Size) throw new IOException("The downloaded file is larger than it should be");
                        await dst.WriteAsync(buf.AsMemory(0, n));
                        var f = (double)got / want.Size;
                        if (f - last >= 0.02) { last = f; progress(f); }
                    }
                }
                string sha;
                using (var fs = File.OpenRead(tmp)) sha = Convert.ToHexString(await SHA256.HashDataAsync(fs)).ToLowerInvariant();
                if (new FileInfo(tmp).Length != want.Size || sha != want.Sha)
                    throw new IOException("The downloaded file is not the one this app expects, so it was not kept");
                File.Move(tmp, Path.Combine(Dir, name), true);
                File.WriteAllText(Path.Combine(Dir, name) + ".sha", want.Sha);
                lock (valid) valid[name] = true;
                Log.Info($"model downloaded: {name}");
                return new { name, ok = true };
            }
            finally { try { if (File.Exists(tmp)) File.Delete(tmp); } catch { /* next time */ } }
        }
        finally { gate.Release(); }
    }
}
