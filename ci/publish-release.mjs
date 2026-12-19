// Updates latest.yml / latest-linux.yml on main and creates the GitLab Release for a tag.
// Called from ci/publish-release.sh after the two installers are uploaded to the generic package.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"

const [version, api, project, base] = process.argv.slice(2)
const token = process.env.RELEASE_BOT_TOKEN
const tag = process.env.CI_COMMIT_TAG

if (!version || !api || !project || !base || !token || !tag) {
  throw new Error("missing arguments or environment")
}

const headers = { "PRIVATE-TOKEN": token, "Content-Type": "application/json" }

async function request(method, path, body) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 600)}`)
  }
  if (response.status === 204) return null
  return response.json().catch(() => null)
}

function manifest(path, artifact, registryName) {
  const url = `${base}/${registryName}`
  const local = `dist/release/${path}`
  if (existsSync(local)) {
    let text = readFileSync(local, "utf8")
    text = text.replace(/^(\s+-\s+url:).*$/gm, `$1 ${url}`)
    text = text.replace(/^(path:).*$/gm, `$1 ${url}`)
    return text.endsWith("\n") ? text : `${text}\n`
  }
  const bytes = readFileSync(artifact)
  const sha512 = createHash("sha512").update(bytes).digest("base64")
  const lines = [
    `version: ${version}`,
    "files:",
    `  - url: ${url}`,
    `    sha512: ${sha512}`,
    `    size: ${statSync(artifact).size}`,
    `path: ${url}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
  ]
  return `${lines.join("\n")}\n`
}

const manifests = [
  {
    file_path: "latest.yml",
    content: manifest("latest.yml", "dist/release/OpenCode Infinite.exe", "OpenCode-Infinite.exe"),
  },
  {
    file_path: "latest-linux.yml",
    content: manifest(
      "latest-linux.yml",
      "dist/release/OpenCode Infinite.AppImage",
      "OpenCode-Infinite.AppImage",
    ),
  },
]

await request("POST", `/projects/${project}/repository/commits`, {
  branch: "main",
  commit_message: `chore(release): update Electron ${version} update manifests`,
  actions: manifests.map((item) => ({ action: "update", file_path: item.file_path, content: item.content })),
})

const release = {
  name: `OpenCode Infinite ${version}`,
  tag_name: tag,
  description: `Electron desktop ${version}: Windows installer and Linux AppImage.`,
  assets: {
    links: [
      {
        name: "OpenCode Infinite.exe (Windows x64)",
        url: `${base}/OpenCode-Infinite.exe`,
        link_type: "package",
      },
      {
        name: "OpenCode Infinite.AppImage (Linux x64)",
        url: `${base}/OpenCode-Infinite.AppImage`,
        link_type: "package",
      },
    ],
  },
}

try {
  await request("POST", `/projects/${project}/releases`, release)
} catch (error) {
  if (!String(error.message).includes(" 409 ")) throw error
  await request("PUT", `/projects/${project}/releases/${encodeURIComponent(tag)}`, {
    name: release.name,
    description: release.description,
  })
}

console.log(`published Electron ${version} (${tag})`)
