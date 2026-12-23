mod auth;
mod cli;
mod crypto;
mod daemon;
mod errors;
mod hub;
mod logger;
mod mcp;
mod panel_mcp;
mod peer;
mod protocol;
mod recorder;
mod service;
mod ws;

fn main() {
    let code = cli::run();
    std::process::exit(code);
}
