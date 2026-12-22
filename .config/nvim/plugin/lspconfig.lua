vim.pack.add { 'https://github.com/neovim/nvim-lspconfig' }

vim.api.nvim_create_autocmd('LspAttach', {
  callback = function(event)
    local map = function(keys, func, desc, mode)
      mode = mode or 'n'
      vim.keymap.set(mode, keys, func, { buffer = event.buf, desc = 'LSP: ' .. desc })
    end

    map('<leader>cr', vim.lsp.buf.rename, '[R]ename')
    map('<leader>ca', vim.lsp.buf.code_action, '[C]ode [A]ction', { 'n', 'x' })
    map('gD', vim.lsp.buf.declaration, '[G]oto [D]eclaration')
    map('K', vim.lsp.buf.hover, 'LSP hover')

    local client = vim.lsp.get_client_by_id(event.data.client_id)
    if client and client.server_capabilities.inlayHintProvider then
      vim.lsp.inlay_hint.enable(true, { bufnr = event.buf })
    end
  end,
})

vim.lsp.config('sourcekit', { filetypes = { 'swift', 'objective-c', 'objective-cpp' } })

vim.lsp.config('rust_analyzer', {
  settings = {
    ['rust-analyzer'] = {
      procMacro = {
        enable = true,
        attributes = {
          enable = true,
        },
      },
      checkOnSave = true,
      check = {
        command = 'clippy',
      },
      inlayHints = {
        typeHints = {
          enable = false,
        },
        closingBraceHints = {
          enable = true,
          minLines = 25,
        },
        closureCaptureHints = {
          enable = true,
        },
      },
    },
  },
})

vim.lsp.config('puyats-ls', {
  cmd = { 'npx', 'puyats-ls', '--stdio' },
  filetypes = {
    'typescript',
  },
  root_dir = function(bufnr, on_dir)
    if vim.fn.bufname(bufnr):match '%.algo.ts$' then
      vim.lsp.config.vtsls.root_dir(bufnr, function(project_root)
        on_dir(project_root)
      end)
    end
  end,
})

vim.lsp.config('harper_ls', {
  settings = {
    ['harper-ls'] = {
      linters = {
        ToDoHyphen = false,
        OrthographicConsistency = false,
        SentenceCapitalization = false,
        Dashes = false,
        ExpandMemoryShorthands = false,
        LongSentences = false,
        SpellCheck = false,
      },
    },
  },
})

vim.lsp.config('typos_lsp', {
  -- typos-lsp must be on your PATH, or otherwise change this to an absolute path to typos-lsp
  -- defaults to typos-lsp if unspecified
  cmd = { 'typos-lsp' },
  -- Logging level of the language server. Logs appear in :LspLog. Defaults to error.
  cmd_env = { RUST_LOG = 'typos_lsp=error' },
  init_options = {
    -- How typos are rendered in the editor, can be one of an Error, Warning, Info or Hint.
    -- Defaults to Info.
    diagnosticSeverity = 'Hint',
  },
})

vim.lsp.config('vtsls', {
  settings = {
    vtsls = {
      autoUseWorkspaceTsdk = true,
    },
  },
})

-- Resolve a server binary from the project's (or uv workspace's) `.venv/bin`, falling back to PATH.
local function venv_bin(exe, start)
  local venv = vim.fs.find('.venv', { upward = true, path = start, type = 'directory' })[1]
  if venv then
    local candidate = vim.fs.joinpath(venv, 'bin', exe)
    if vim.fn.executable(candidate) == 1 then
      return candidate
    end
  end
  return exe
end

local function venv_server_cmd(exe)
  return function(dispatchers, config)
    local cwd = config.root_dir or vim.fs.dirname(vim.api.nvim_buf_get_name(0))
    return vim.lsp.rpc.start({ venv_bin(exe, cwd), 'server' }, dispatchers, {
      cwd = cwd,
      env = config.cmd_env,
    })
  end
end

vim.lsp.config('ty', {
  cmd = venv_server_cmd 'ty',
  init_options = {
    -- Let ty discover uv workspaces/projects (needs uv >= 0.13.2).
    experimental = { useUv = 'on' },
  },
})

vim.lsp.config('ruff', {
  cmd = venv_server_cmd 'ruff',
})

local enabled_lsps = {
  'lua_ls',
  'gopls',
  'vtsls',
  'rust_analyzer',
  'basedpyright',
  'circom-lsp',
  'sourcekit',
  -- 'harper_ls',
  'zls',
  'puyats-ls',
  'clangd',
  'kotlin_lsp',
  'denols',
  'typos_lsp',
  'ty',
  'ruff',
}

for _, lsp in ipairs(enabled_lsps) do
  vim.lsp.enable(lsp)
end
