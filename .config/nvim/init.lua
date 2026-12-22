require 'keymaps'
require 'options'
require 'diagnostic'
require 'autocmds'

vim.treesitter.language.register('python', 'sage')

-- Indent one level inside brackets and align the closing bracket with the opening line
vim.g.python_indent = {
  open_paren = 'shiftwidth()',
  nested_paren = 'shiftwidth()',
  continue = 'shiftwidth()',
  closed_paren_align_last_line = false,
}

vim.api.nvim_create_autocmd('FileType', {
  pattern = { 'json', 'jsonc' },
  callback = function()
    vim.opt_local.conceallevel = 0
    vim.opt_local.concealcursor = ''
  end,
})

-- Sync clipboard between OS and Neovim.
--  Schedule the setting after `UiEnter` because it can increase startup-time.
--  Remove this option if you want your OS clipboard to remain independent.
--  See `:help 'clipboard'`
vim.schedule(function()
  vim.g.clipboard = {
    name = 'OSC 52',
    copy = {
      ['+'] = require('vim.ui.clipboard.osc52').copy '+',
      ['*'] = require('vim.ui.clipboard.osc52').copy '*',
    },
    -- Wezterm doesn't support paste via OSC 52, but neovim needs a full table for vim.g.clipboard
    paste = {
      ['+'] = function()
        return { vim.fn.split(vim.fn.getreg '"', '\n'), vim.fn.getregtype '"' }
      end,
      ['*'] = function()
        return { vim.fn.split(vim.fn.getreg '"', '\n'), vim.fn.getregtype '"' }
      end,
    },
  }

  vim.opt.clipboard = 'unnamedplus'
end)

local og_open = vim.ui.open

---@diagnostic disable-next-line: duplicate-set-field
vim.ui.open = function(uri)
  local osc52_copy = require('vim.ui.clipboard.osc52').copy '+'
  osc52_copy { uri }
  og_open(uri)
  return { code = 0 }, nil
end
