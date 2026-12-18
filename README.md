# dotfiles

This repository uses `$HOME` as its work tree, so tracked paths mirror the
files in your home directory (for example, `.config/nvim` and `.zshrc`).

Setup via

```sh
curl -fsSL https://raw.githubusercontent.com/joe-p/dotfiles/refs/heads/master/.setup_dotfiles.sh | sh
```

The `.gitignore` is a whitelist: files in `$HOME` are ignored
unless they are explicitly managed by this repository.
