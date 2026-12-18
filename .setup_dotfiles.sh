git clone --bare https://github.com/joe-p/dotfiles.git $HOME/.dotfiles
git --git-dir="$HOME/.dotfiles/" --work-tree=$HOME checkout
git --git-dir="$HOME/.dotfiles/" --work-tree=$HOME submodule update --init --recursive
git --git-dir="$HOME/.dotfiles" config --add remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
