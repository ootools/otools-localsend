//! Local IPv4 interface enumeration for LAN multicast discovery.
//!
//! Windows picks the interface with the lowest metric for multicast sends and
//! `join_multicast_v4(group, INADDR_ANY)` only joins a single default interface.
//! With VPNs / virtual adapters installed (Tailscale, VMware, Hyper-V...) the
//! send and receive interfaces can differ, so a peer sees our announces but we
//! never see theirs. Joining and sending on every usable local IPv4 interface
//! removes that asymmetry.
//!
//! The enumeration is deliberately dependency-light: `windows-sys` / `libc`
//! are already transitive dependencies in the lockfile, so no new crate
//! versions are pulled in.

use std::net::Ipv4Addr;

/// An IPv4 address configured on a local, up, non-loopback interface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LocalInterface {
    pub address: Ipv4Addr,
}

/// True for addresses we should use for LAN discovery.
///
/// Skips unspecified, loopback, link-local (APIPA) and multicast addresses;
/// those can never be a useful source interface for a LAN announcement.
pub fn is_usable_discovery_address(address: Ipv4Addr) -> bool {
    let octets = address.octets();
    !address.is_unspecified()
        && !address.is_loopback()
        && !address.is_link_local()
        && !address.is_multicast()
        && !address.is_broadcast()
        // 100.64.0.0/10 is CGNAT (Tailscale's 100.x addresses live here). It is
        // not a LAN segment and multicast there never reaches real LAN peers.
        && !(octets[0] == 100 && (octets[1] & 0xc0) == 64)
}

/// Enumerate IPv4 addresses on operationally-up local interfaces.
///
/// Results are deduplicated and sorted for deterministic output. An empty
/// vector means enumeration is unavailable on this platform; callers should
/// fall back to the historical `INADDR_ANY` behavior.
pub fn local_ipv4_interfaces() -> Vec<Ipv4Addr> {
    #[cfg(windows)]
    let mut addresses = windows_interfaces();
    #[cfg(unix)]
    let mut addresses = unix_interfaces();
    #[cfg(not(any(windows, unix)))]
    let mut addresses: Vec<Ipv4Addr> = Vec::new();

    addresses.retain(|address| is_usable_discovery_address(*address));
    addresses.sort_unstable_by_key(|address| address.octets());
    addresses.dedup();
    addresses
}

#[cfg(windows)]
fn windows_interfaces() -> Vec<Ipv4Addr> {
    use std::ptr;
    use windows_sys::Win32::Foundation::ERROR_BUFFER_OVERFLOW;
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, IP_ADAPTER_ADDRESSES_LH, IP_ADAPTER_UNICAST_ADDRESS_LH,
        GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    // Recommended initial size from MSDN; grow if the API asks for more.
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size: u32 = 15 * 1024;
    let mut buffer = vec![0u8; size as usize];
    let result = unsafe {
        GetAdaptersAddresses(
            AF_INET as u32,
            flags,
            ptr::null(),
            buffer.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
            &mut size,
        )
    };
    if result == ERROR_BUFFER_OVERFLOW {
        buffer.resize(size as usize, 0);
        let result = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                flags,
                ptr::null(),
                buffer.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut size,
            )
        };
        if result != 0 {
            return Vec::new();
        }
    } else if result != 0 {
        return Vec::new();
    }

    let mut addresses = Vec::new();
    let mut adapter = buffer.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    // Defensive cap: a malformed/stale linked list must not hang discovery.
    for _ in 0..256 {
        if adapter.is_null() {
            break;
        }
        let adapter_ref = unsafe { &*adapter };
        if adapter_ref.OperStatus == IfOperStatusUp {
            let mut unicast = adapter_ref.FirstUnicastAddress;
            for _ in 0..64 {
                if unicast.is_null() {
                    break;
                }
                let unicast_ref: &IP_ADAPTER_UNICAST_ADDRESS_LH = unsafe { &*unicast };
                let sockaddr = unicast_ref.Address.lpSockaddr as *const SOCKADDR_IN;
                if !sockaddr.is_null() {
                    let family = unsafe { (*sockaddr).sin_family };
                    if family == AF_INET {
                        // SOCKADDR_IN.sin_addr holds bytes in network order.
                        // Reading it as u32 flips them on little-endian hosts,
                        // so round-trip through native-endian bytes to recover
                        // the dotted-quad octets on any platform.
                        let raw = unsafe { (*sockaddr).sin_addr.S_un.S_addr };
                        addresses.push(Ipv4Addr::from(raw.to_ne_bytes()));
                    }
                }
                unicast = unicast_ref.Next;
            }
        }
        adapter = adapter_ref.Next;
    }
    let _ = size; // keep the mutable out-parameter alive until after traversal
    addresses
}

#[cfg(unix)]
fn unix_interfaces() -> Vec<Ipv4Addr> {
    use libc::{freeifaddrs, getifaddrs, sockaddr_in, AF_INET};

    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { getifaddrs(&mut head) } != 0 {
        return Vec::new();
    }
    let mut addresses = Vec::new();
    let mut current = head;
    while !current.is_null() {
        let entry = unsafe { &*current };
        if !entry.ifa_addr.is_null() && unsafe { (*entry.ifa_addr).sa_family } as i32 == AF_INET {
            let sockaddr = entry.ifa_addr as *const sockaddr_in;
            let raw = unsafe { (*sockaddr).sin_addr.s_addr };
            addresses.push(Ipv4Addr::from(raw.to_ne_bytes()));
        }
        current = entry.ifa_next;
    }
    unsafe { freeifaddrs(head) };
    addresses
}

#[cfg(test)]
mod tests {
    use super::is_usable_discovery_address;
    use std::net::Ipv4Addr;

    #[test]
    fn usable_address_filter_skips_special_ranges() {
        let parse = |s: &str| s.parse::<Ipv4Addr>().unwrap();
        assert!(is_usable_discovery_address(parse("192.168.31.41")));
        assert!(is_usable_discovery_address(parse("172.26.16.1")));
        assert!(is_usable_discovery_address(parse("10.0.0.5")));
        assert!(!is_usable_discovery_address(parse("0.0.0.0")));
        assert!(!is_usable_discovery_address(parse("127.0.0.1")));
        assert!(!is_usable_discovery_address(parse("169.254.152.51")));
        assert!(!is_usable_discovery_address(parse("224.0.0.167")));
        assert!(!is_usable_discovery_address(parse("255.255.255.255")));
        assert!(!is_usable_discovery_address(parse("100.92.190.46"))); // Tailscale CGNAT
    }

    #[test]
    fn local_enumeration_is_deduplicated_and_sorted() {
        let addresses = super::local_ipv4_interfaces();
        let mut sorted = addresses.clone();
        sorted.sort_unstable_by_key(|address| address.octets());
        sorted.dedup();
        assert_eq!(addresses, sorted, "enumeration must be sorted and deduped");
        for address in &addresses {
            assert!(is_usable_discovery_address(*address));
        }
    }
}
