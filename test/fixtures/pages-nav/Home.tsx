import { useKustoNavigation } from '@expressjs-kusto/react/client';
import logo from './logo.svg';
import './home.css';

export default function Home({ name }: { name?: string }) {
    const nav = useKustoNavigation();
    return (
        <main>
            <img src={logo} alt="logo" />
            <p className="home">Hello {name}</p>
            <span data-nav={nav.state}>{nav.state}</span>
        </main>
    );
}
